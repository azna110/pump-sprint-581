# pump-sprint-581

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b/azna110/pump-sprint-581/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b/azna110/pump-sprint-581/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-24-476f775b)

A deterministic paper-trading bot for make.fun's "Pump.fun 6H Paper Sprint (Dec 24 Alpha): Free Entry, Top 10 Paid" bounty. It waits for early confirmation on a new coin — repeated buys from several wallets, buy volume ahead of sell volume, price lifted off launch but not vertical — buys a modest capped slice, and manages the exit with a stop-loss, a take-profit, a trailing stop, and a time stop. Paper money only; no real funds are traded.

## Run

Requires Node 22.18 or later. The grader runs it as:

```sh
node main.ts
```

It speaks the `agent-fun/replay/v2` protocol on stdin/stdout through the vendored SDK shim in `vendor/makefun-bot.ts`. The strategy is deterministic: no clock, no randomness, no network.

## License

MIT — see [LICENSE](LICENSE).
