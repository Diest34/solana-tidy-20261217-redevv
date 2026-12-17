// Local tests for the Momentum Gate. Run with: node --test strategy.test.ts
//
// Each test builds a BarsState from the vendored shim (the same state object
// the grader's run uses), feeds it synthetic hourly batches, and checks the
// orders the gate decides. Prices are raw integers at price_scale 6, so a
// close of 100_000_000 means 100 USDC; quantities are at qty_scale 6.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BarsState, type Batch, type Hello } from './vendor/makefun-bars.ts';
import { MomentumGate, PARAMS } from './strategy.ts';

const SYMBOLS = ['FARTCOIN', 'JITOSOL', 'POPCAT', 'RAY', 'SOL', 'WETH', 'WIF'];
const USDC = 1_000_000n;

function hello(warmupBars?: number): Hello {
  return {
    type: 'hello',
    protocol: 'agent-fun/bars-replay/v1',
    seed: '7',
    symbols: SYMBOLS.map((symbol) => ({
      symbol,
      mint: 'So11111111111111111111111111111111111111112',
      price_scale: 6,
      qty_scale: 6,
    })),
    capital: { quote: 'USDC', quote_scale: 6, quote_units: (10_000n * USDC).toString() },
    bar_interval: '1h',
    first_close_ms: 0,
    caps: { max_open_positions: 10, max_orders_per_bar: 16, max_weight_bps: 2500, shorts: false, leverage: false },
    fees: { fee_bps: 10, slippage_bps: 5, min_notional_quote_units: USDC.toString() },
    latency_bars: 1,
    ...(warmupBars === undefined ? {} : { warmup_bars: warmupBars }),
  };
}

interface Feed {
  state: BarsState;
  gate: MomentumGate;
  seq: number;
  /** Send one batch: closes in USDC per symbol (missing symbols sit at 100), optional account override. */
  send(closes: Record<string, number>, account?: Batch['account']): ReturnType<MomentumGate['decide']>;
}

function feed(warmupBars?: number): Feed {
  const state = new BarsState(hello(warmupBars));
  const gate = new MomentumGate();
  const self: Feed = {
    state,
    gate,
    seq: 0,
    send(closes, account) {
      const bars = SYMBOLS.map((symbol) => {
        const close = Math.round((closes[symbol] ?? 100) * 1_000_000);
        return {
          symbol,
          t: self.seq * 3_600_000,
          o: '100000000',
          h: close.toString(),
          l: close.toString(),
          c: close.toString(),
          v: null,
          o_depth: ['3000000000000'],
          c_depth: ['3000000000000'],
        };
      });
      const batch: Batch = {
        type: 'batch',
        seq: self.seq,
        t: self.seq * 3_600_000,
        bars,
        fills: [],
        account: account ?? {
          cash_quote_units: (10_000n * USDC).toString(),
          positions: [],
          equity_quote_units: (10_000n * USDC).toString(),
        },
      };
      self.seq += 1;
      state.applyBatch(batch);
      return gate.decide(state, batch);
    },
  };
  return self;
}

function accountWith(symbol: string, units: number, cashUsdc: number, equityUsdc: number): Batch['account'] {
  return {
    cash_quote_units: BigInt(Math.round(cashUsdc * 1_000_000)).toString(),
    positions: [
      {
        symbol,
        qty: BigInt(Math.round(units * 1_000_000)).toString(),
        cost_quote_units: '0',
      },
    ],
    equity_quote_units: BigInt(Math.round(equityUsdc * 1_000_000)).toString(),
  };
}

test('score is null before any bar and uses the first open early on', () => {
  const f = feed();
  assert.equal(f.gate.score('SOL'), null);
  f.send({ SOL: 102 });
  assert.ok(Math.abs((f.gate.score('SOL') ?? 0) - 0.02) < 1e-12);
});

test('a move under the entry gate buys nothing', () => {
  const f = feed();
  const orders = f.send({ SOL: 101, WETH: 101.3 });
  assert.deepEqual(orders, []);
  assert.equal(f.gate.held.size, 0);
});

test('a move through the entry gate buys the 22% target', () => {
  const f = feed();
  const orders = f.send({ SOL: 102 });
  assert.equal(orders.length, 1);
  assert.equal(orders[0]!.side, 'buy');
  assert.equal(orders[0]!.symbol, 'SOL');
  if (orders[0]!.side === 'buy') {
    assert.equal(BigInt(orders[0]!.notional_quote_units as bigint), 2_200n * USDC);
  }
});

test('at most four positions, strongest first', () => {
  const f = feed();
  const orders = f.send({ SOL: 106, WETH: 105, WIF: 104, RAY: 103, POPCAT: 102, FARTCOIN: 101.5 });
  assert.deepEqual(new Set(orders.map((o) => o.symbol)), new Set(['SOL', 'WETH', 'WIF', 'RAY']));
  assert.equal(f.gate.held.size, PARAMS.maxPositions);
});

test('ranking ties break by symbol name', () => {
  const f = feed();
  f.send({ WIF: 103, SOL: 103, RAY: 103 });
  assert.deepEqual(
    f.gate.ranking(SYMBOLS).slice(0, 3).map((r) => r.symbol),
    ['RAY', 'SOL', 'WIF'],
  );
});

test('momentum decay through the exit gate sells the whole position', () => {
  const f = feed();
  f.send({ SOL: 102 });
  // 22 units at 99 USDC is worth 2178; equity 7800 cash + 2178.
  const orders = f.send({ SOL: 99 }, accountWith('SOL', 22, 7_800, 9_978));
  assert.equal(orders.length, 1);
  assert.equal(orders[0]!.side, 'sell');
  if (orders[0]!.side === 'sell') assert.equal(BigInt(orders[0]!.qty as bigint), 22n * USDC);
  assert.equal(f.gate.held.has('SOL'), false);
});

test('the trailing stop exits even while the score is still positive', () => {
  const f = feed();
  f.send({ SOL: 102 });
  f.send({ SOL: 110 }, accountWith('SOL', 22, 7_800, 10_220));
  // 110 -> 107 is -2.7% from the peak close, past the 2.5% stop, while the
  // return since the first open is still +7%.
  const orders = f.send({ SOL: 107 }, accountWith('SOL', 22, 7_800, 10_154));
  assert.equal(orders.length, 1);
  assert.equal(orders[0]!.side, 'sell');
  assert.equal(f.gate.held.has('SOL'), false);
});

test('a cooled-down symbol cannot re-enter until the cooldown passes', () => {
  const f = feed();
  f.send({ SOL: 102 }); // seq 0: enter
  f.send({ SOL: 99 }, accountWith('SOL', 22, 7_800, 9_978)); // seq 1: exit, cooldown to seq 7
  for (let seq = 2; seq < 7; seq++) {
    const orders = f.send({ SOL: 103 });
    assert.deepEqual(orders, [], `seq ${seq} should still be cooling down`);
  }
  const orders = f.send({ SOL: 103 }); // seq 7: cooldown over
  assert.equal(orders.length, 1);
  assert.equal(orders[0]!.side, 'buy');
});

test('no signal change and no drift means no orders', () => {
  const f = feed();
  f.send({ SOL: 102 });
  const orders = f.send({ SOL: 102.5 }, accountWith('SOL', 22, 7_800, 10_055));
  assert.deepEqual(orders, []);
});

test('a drifted weight is trimmed back toward target', () => {
  const f = feed();
  f.send({ SOL: 102 });
  // SOL doubled: 22 units at 204 = 4488 of 12288 equity (36.5%), far over target.
  const orders = f.send({ SOL: 204 }, accountWith('SOL', 22, 7_800, 12_288));
  assert.equal(orders.length, 1);
  assert.equal(orders[0]!.side, 'sell');
  if (orders[0]!.side === 'sell') {
    const sold = BigInt(orders[0]!.qty as bigint);
    assert.ok(sold > 0n && sold < 22n * USDC, 'partial trim, not a full exit');
  }
  assert.equal(f.gate.held.has('SOL'), true);
});

test('sells are ordered before buys in a rotation', () => {
  const f = feed();
  f.send({ SOL: 102, WETH: 102, WIF: 102, RAY: 102 });
  // SOL decays out; POPCAT jumps through the gate into the freed slot.
  const account: Batch['account'] = {
    cash_quote_units: (1_200n * USDC).toString(),
    positions: ['SOL', 'WETH', 'WIF', 'RAY'].map((symbol) => ({
      symbol,
      qty: (22n * USDC).toString(),
      cost_quote_units: '0',
    })),
    equity_quote_units: (10_000n * USDC).toString(),
  };
  const orders = f.send({ SOL: 99, WETH: 102, WIF: 102, RAY: 102, POPCAT: 103 }, account);
  assert.equal(orders[0]!.side, 'sell');
  assert.ok(orders.some((o) => o.side === 'sell' && o.symbol === 'SOL'));
  assert.ok(orders.findIndex((o) => o.side === 'buy') > orders.map((o) => o.side).lastIndexOf('sell'));
  const buy = orders.find((o) => o.side === 'buy');
  assert.equal(buy?.symbol, 'POPCAT');
});

test('warm-up batches record history but place no orders', () => {
  const f = feed(2);
  assert.deepEqual(f.send({ SOL: 105 }), []);
  assert.deepEqual(f.send({ SOL: 106 }), []);
  assert.equal(f.gate.held.size, 0);
  const orders = f.send({ SOL: 106 });
  assert.equal(orders.length, 1);
  assert.equal(orders[0]!.side, 'buy');
});

test('the score switches to the trailing lookback once history is long enough', () => {
  const f = feed();
  for (let i = 0; i < PARAMS.lookbackBars; i++) f.send({ SOL: 100 });
  f.send({ SOL: 110 });
  // Reference is now the close 18 bars back (100), not the first open.
  assert.ok(Math.abs((f.gate.score('SOL') ?? 0) - 0.1) < 1e-12);
  for (let i = 0; i < PARAMS.lookbackBars; i++) f.send({ SOL: 110 });
  assert.ok(Math.abs(f.gate.score('SOL') ?? 1) < 1e-12);
});

test('every order carries the slippage guard and a positive amount', () => {
  const f = feed();
  const orders = f.send({ SOL: 105, WETH: 104, WIF: 103, RAY: 102, POPCAT: 101.8 });
  assert.ok(orders.length > 0);
  for (const order of orders) {
    assert.equal(order.max_slippage_bps, PARAMS.maxSlippageBps);
    const amount = order.side === 'buy' ? order.notional_quote_units : order.qty;
    assert.ok(BigInt(amount as bigint) > 0n);
  }
});
