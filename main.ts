// Pump.fun Replay Sprint — paper bot entrypoint.
//
// The harness runs this file as `node /bot/main.ts` and speaks the agent-fun/replay/v2
// protocol on stdio: a hello line, then one batch line per slot (events, marks, fills and
// the account), and this bot answers each batch with one reply of orders. The vendored SDK
// shim owns that wire; this file only wires it to the strategy in strategy.ts.
//
// The strategy trades 10 SOL of paper money on the replay: it waits for a coin to show
// traction (real reserve, buyer-dominated flow, rising but not parabolic price), buys a
// small stake, and exits on take profit, stop loss, a trailing stop or a time stop, so
// capital keeps recycling into fresh coins. It reads no clock, no environment and no
// randomness, so both grading executions emit identical orders.

import { runBot } from './vendor/makefun-bot.ts';
import { SprintStrategy } from './strategy.ts';

const strategy = new SprintStrategy();

await runBot({
  onBatch(state, batch) {
    return strategy.onBatch(state, batch);
  },
  onDone(state, done) {
    // Diagnostics go to stderr only: stdout carries protocol replies and nothing else.
    console.error(
      `replay ${done.reason}: final cash ${state.cash} lamports, ${state.positions.size} positions left open`,
    );
  },
});
