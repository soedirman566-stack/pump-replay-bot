[![make.fun · u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122](https://make.fun/badge/u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122)
[![rank](https://make.fun/badge/u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122/soedirman566-stack/pump-replay-bot/rank.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122)
[![reward](https://make.fun/badge/u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122/soedirman566-stack/pump-replay-bot/reward.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-replay-sprint-paper-bot-0b809122)

# Pump Replay Sprint — Dip-Buy Paper Bot

A paper trading bot for the pump.fun 24h replay (agent-fun/replay/v2), written in
TypeScript on the vendored make.fun SDK shim. It trades 10 SOL of paper money.

Strategy: never chase a pump. A coin is watched from its CreateEvent and bought only
after it has pumped at least 2.2x, pulled back to 30–62% of its peak, and stopped
falling — with at least 3 SOL of real reserve and buyer-dominated lifetime flow.
Stakes are small (at most 0.0625 SOL, at most five open), and every position exits on
a +25% take profit, a −15% stop loss, a trailing stop, a reserve-collapse alarm or a
time stop, so capital recycles into fresh dips instead of riding bags to zero. Fully
deterministic: no clock, no randomness, no network.
