// Tidy Panda Momentum Gate — an original, deterministic hourly strategy for
// the agent-fun/bars-replay/v1 harness.
//
// Idea, in one paragraph: over a 72-hour forward window the expensive mistake
// is sitting fully invested through a broad Solana drawdown just to mirror
// buy-and-hold, and the second expensive mistake is churning every hour and
// paying the fee + slippage + pool-impact toll on every rotation. So this bot
// holds cash by default and only commits capital to a symbol whose trailing
// 18-hour return has cleared a demanding entry gate (+1.4%). At most four
// symbols are held, each targeted at 22% of equity (under the 25% per-symbol
// cap, leaving a cash buffer so a rotation buy is rarely cash-starved). A
// position is dropped when its 18-hour return decays below -0.3% or when the
// close falls 2.5% under the highest close seen since entry (a trailing
// stop), and a dropped symbol must cool down for six bars before it can
// re-enter, which keeps the bot from whipsawing around the gate. Between
// signal changes the bot does nothing unless a held weight has drifted more
// than 3% of equity from target, so most bars produce no orders at all.
//
// Everything is a pure function of the bars the harness sends: no clock, no
// randomness, no environment, no network. Ties in the momentum ranking break
// by symbol name so two runs always agree byte for byte.

import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

export const PARAMS = {
  /** Trailing window, in hourly bars, for the momentum score. */
  lookbackBars: 18,
  /** A symbol may enter only when its trailing return exceeds this. */
  entryGate: 0.014,
  /** A held symbol exits when its trailing return falls below this. */
  exitGate: -0.003,
  /** Trailing stop: exit when the close is this far under the post-entry peak close. */
  trailingStop: 0.025,
  /** Bars a symbol must wait after an exit before it may enter again. */
  cooldownBars: 6,
  /** Maximum simultaneous positions. */
  maxPositions: 4,
  /** Target weight per held symbol, as a fraction of equity. */
  targetWeight: 0.22,
  /** Rebalance a held weight only when it drifts this far (fraction of equity). */
  driftBand: 0.03,
  /** Ignore target adjustments smaller than this fraction of equity. */
  minAdjustFraction: 0.003,
  /** Slippage guard handed to the harness on every order. */
  maxSlippageBps: 500,
} as const;

interface HeldPosition {
  entrySeq: number;
  peakClose: bigint;
}

export class MomentumGate {
  /** Close history per symbol, oldest first, as raw scaled integers. */
  readonly closes = new Map<string, bigint[]>();
  /** First open seen per symbol: the reference for scores before a full lookback exists. */
  readonly firstOpen = new Map<string, bigint>();
  readonly held = new Map<string, HeldPosition>();
  readonly cooldownUntil = new Map<string, number>();
  /** Set when a rotation buy could not be funded from cash on hand; retried next bar. */
  private rebalancePending = false;

  /**
   * Trailing return over the lookback window. Early in the window, before a
   * full lookback of closes exists, the score is the return since the first
   * open, so a strong opening move can still clear the entry gate.
   */
  score(symbol: string): number | null {
    const history = this.closes.get(symbol);
    if (history === undefined || history.length === 0) return null;
    const latest = history[history.length - 1]!;
    const reference =
      history.length > PARAMS.lookbackBars
        ? history[history.length - 1 - PARAMS.lookbackBars]!
        : this.firstOpen.get(symbol);
    if (reference === undefined || reference === 0n) return null;
    return Number(latest) / Number(reference) - 1;
  }

  /** Symbols ranked by score, strongest first; ties break by name for determinism. */
  ranking(symbols: readonly string[]): { symbol: string; score: number }[] {
    const scored: { symbol: string; score: number }[] = [];
    for (const symbol of symbols) {
      const value = this.score(symbol);
      if (value !== null) scored.push({ symbol, score: value });
    }
    scored.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
    return scored;
  }

  /** Fold one batch of bars into the history. Called for warm-up batches too. */
  observe(batch: Batch): void {
    for (const bar of batch.bars) {
      if (!this.firstOpen.has(bar.symbol)) this.firstOpen.set(bar.symbol, BigInt(bar.o));
      const history = this.closes.get(bar.symbol) ?? [];
      history.push(BigInt(bar.c));
      this.closes.set(bar.symbol, history);
      const position = this.held.get(bar.symbol);
      if (position !== undefined && BigInt(bar.c) > position.peakClose) {
        position.peakClose = BigInt(bar.c);
      }
    }
  }

  /**
   * Decide the orders for one batch: exits first, then entries into free
   * slots, then (only when something changed, a buy is still unfunded, or a
   * weight drifted outside its band) the trades that move the account to the
   * target weights.
   */
  decide(state: BarsState, batch: Batch): OrderInput[] {
    this.observe(batch);
    if (state.warmingUp) return [];

    const symbols = [...state.symbols.keys()];
    const ranked = this.ranking(symbols);
    const scoreOf = new Map(ranked.map((entry) => [entry.symbol, entry.score]));
    let changed = false;

    // Exits: momentum decayed through the exit gate, or the trailing stop hit.
    for (const [symbol, position] of [...this.held]) {
      const latest = state.close(symbol);
      const score = scoreOf.get(symbol);
      const decayed = score !== undefined && score < PARAMS.exitGate;
      const stopped =
        latest !== null &&
        Number(latest) < Number(position.peakClose) * (1 - PARAMS.trailingStop);
      if (decayed || stopped) {
        this.held.delete(symbol);
        this.cooldownUntil.set(symbol, batch.seq + PARAMS.cooldownBars);
        changed = true;
      }
    }

    // Entries: strongest symbols first, only through the entry gate, only
    // into a free slot, and never during a post-exit cooldown.
    for (const { symbol, score } of ranked) {
      if (this.held.size >= PARAMS.maxPositions) break;
      if (this.held.has(symbol)) continue;
      if (score <= PARAMS.entryGate) continue;
      if (batch.seq < (this.cooldownUntil.get(symbol) ?? -1)) continue;
      const latest = state.close(symbol);
      if (latest === null) continue;
      this.held.set(symbol, { entrySeq: batch.seq, peakClose: latest });
      changed = true;
    }

    if (!changed && !this.rebalancePending && !this.drifted(state)) return [];
    return this.ordersTowardTargets(state, symbols);
  }

  /** True when any held weight sits outside the drift band around its target. */
  private drifted(state: BarsState): boolean {
    if (state.equity === 0n) return false;
    const band = (state.equity * BigInt(Math.round(PARAMS.driftBand * 10_000))) / 10_000n;
    for (const symbol of this.held.keys()) {
      const qty = state.positions.get(symbol)?.qty ?? 0n;
      const value = state.value(symbol, qty);
      const target = this.targetValue(state);
      if (value > target + band || value + band < target) return true;
    }
    return false;
  }

  private targetValue(state: BarsState): bigint {
    return (state.equity * BigInt(Math.round(PARAMS.targetWeight * 10_000))) / 10_000n;
  }

  /**
   * Sells before buys (a sell's proceeds cannot fund a same-reply buy, so a
   * buy is sized against cash already on hand and any shortfall is retried
   * on the next bar via rebalancePending). Adjustments below the minimum
   * fraction, and buys below the harness minimum notional, are skipped.
   */
  private ordersTowardTargets(state: BarsState, symbols: readonly string[]): OrderInput[] {
    const orders: OrderInput[] = [];
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const minAdjust =
      (state.equity * BigInt(Math.round(PARAMS.minAdjustFraction * 10_000))) / 10_000n;
    const target = this.targetValue(state);
    this.rebalancePending = false;

    for (const symbol of symbols) {
      const qty = state.positions.get(symbol)?.qty ?? 0n;
      if (qty === 0n) continue;
      const value = state.value(symbol, qty);
      const wanted = this.held.has(symbol) ? target : 0n;
      if (value <= wanted + minAdjust) continue;
      const excess = value - wanted;
      // Sell the whole position when exiting; otherwise the excess fraction.
      const sellQty = wanted === 0n ? qty : (qty * excess) / value;
      if (sellQty === 0n) continue;
      orders.push({
        side: 'sell',
        symbol,
        qty: sellQty,
        max_slippage_bps: PARAMS.maxSlippageBps,
      });
    }

    let cash = state.cash;
    for (const symbol of symbols) {
      if (!this.held.has(symbol)) continue;
      const qty = state.positions.get(symbol)?.qty ?? 0n;
      const value = state.value(symbol, qty);
      if (value + minAdjust >= target) continue;
      let buy = target - value;
      const room = state.weightRoom(symbol);
      if (buy > room) buy = room;
      if (buy > cash) {
        buy = cash;
        this.rebalancePending = true;
      }
      if (buy < minNotional || buy <= minAdjust) {
        if (target - value > minAdjust) this.rebalancePending = true;
        continue;
      }
      cash -= buy;
      orders.push({
        side: 'buy',
        symbol,
        notional_quote_units: buy,
        max_slippage_bps: PARAMS.maxSlippageBps,
      });
    }

    return orders;
  }
}
