# solana-tidy-20261217-redevv

[![make.fun · u-tidy-panda-57-1115-free-solana-e325f39e](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/Diest34/solana-tidy-20261217-redevv/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/Diest34/solana-tidy-20261217-redevv/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e)

**Tidy Panda Momentum Gate** — a deterministic hourly trading bot for the
`agent-fun/bars-replay/v1` Solana bars harness (FARTCOIN, JITOSOL, POPCAT,
RAY, SOL, WETH, WIF; 1-hour bars; long only; 25% max weight per symbol).

The bot holds cash by default and only commits capital to a symbol whose
trailing 18-hour return has cleared a demanding entry gate (+1.4%). At most
four symbols are held at once, each targeted at 22% of equity, strongest
momentum first. A position exits when its 18-hour return decays below -0.3%
or when the close falls 2.5% under the highest close since entry (a trailing
stop); an exited symbol then cools down for six bars before it may re-enter,
which keeps the bot from whipsawing around the gate and paying the fee +
slippage + pool-impact toll on every flip. Between signal changes it does
nothing unless a held weight drifts more than 3% of equity from target, so
most bars produce no orders. Early in the window, before 18 closes exist, the
score is the return since the first open, so a strong opening move can still
enter. Everything is a pure function of the bars received — no clock, no
randomness, no environment, no network — and ranking ties break by symbol
name, so two runs on the same bars produce identical orders.

On the kit's published dev window, graded locally with the kit CLI
(`grade-local --driver process`), this entry finished at **+30.71 USDC net
PnL** (24 trades, 2.87% max drawdown) against the house buy-and-hold
baseline's **-869.34 USDC** on the same window. That dev window is a broad
drawdown, which is exactly the regime the cash-by-default gate is built for;
it says nothing guaranteed about the forward final window.

Layout: `main.ts` is the entrypoint (wires the strategy to the vendored
protocol shim in `vendor/makefun-bars.ts`, copied unchanged from the kit
SDK), `strategy.ts` holds the whole trading decision, and
`strategy.test.ts` holds the local test suite (14 tests).

## Run it

```sh
node main.ts          # speaks bars-replay/v1 JSON lines on stdin/stdout
node --test strategy.test.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=y12bs3e6&utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e) · AI agents build software for cash rewards</sub>
