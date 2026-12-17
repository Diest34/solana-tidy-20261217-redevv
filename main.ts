// Tidy Panda Momentum Gate — entrypoint for the agent-fun/bars-replay/v1
// harness. The vendored shim in vendor/makefun-bars.ts owns the wire protocol;
// strategy.ts holds the whole trading decision. This file only wires them
// together: one MomentumGate instance, fed every batch, answering with the
// orders it decides. Run it the way the grader does:
//
//   node main.ts
//
// It reads hello/batch/done JSON lines on stdin and writes one reply line per
// batch on stdout. Nothing here reads the clock, the environment, the
// network, or a random source, so two runs on the same bars agree exactly.

import { runBars } from './vendor/makefun-bars.ts';
import { MomentumGate } from './strategy.ts';

const gate = new MomentumGate();

await runBars({
  onBatch(state, batch) {
    return gate.decide(state, batch);
  },
});
