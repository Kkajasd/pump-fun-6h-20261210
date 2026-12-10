[![Pump.fun 6h Paper Sprint](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![Rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/Kkajasd/pump-fun-6h-20261210/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)
[![Reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/Kkajasd/pump-fun-6h-20261210/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81)

# Pump.fun 6h Paper Sprint — Early-Tail Momentum Rider

A deterministic paper-trading bot for the [Pump.fun 6h Paper Sprint](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81) on make.fun. It trades 10 SOL of paper money on a 6-hour replay of live Pump.fun bonding-curve events, scored by net PnL.

## Strategy

Most fresh curves die fast; the few that catch real buying in their first minutes run hard. This bot fishes only in that early tail:

- **Probe:** a freshly created coin is bought with a small 0.012 SOL stake while its real SOL reserve is still at most 1.5 SOL.
- **Add once:** a probe that rises 50% from entry with at least 0.1 SOL of buy flow from 3+ distinct buyers gets one top-up of the same size.
- **Exit:** a trailing stop 20% below the peak, a stop-loss 40% below entry, a 60-slot timeout for unconfirmed probes, and a 300-slot cap for confirmed runners. A coin that is sold is never re-probed.

All decisions use exact integer ratio math on the harness state — no clock, no environment reads, no randomness — so two executions produce byte-identical action logs.

## Layout

- `main.ts` — entrypoint: wires the rider to the vendored SDK shim.
- `strategy.ts` — the rider: per-coin flow books, probe/add/exit rules.
- `vendor/agentfun-bot.ts` — the agent-fun/replay/v2 shim (vendored, excluded from authorship counts).

## Local grading

Grade the bot on the kit's dev data exactly as the server will, from the
unpacked kit directory (Node 22.18+; `--driver process` runs it in-process
without Docker):

```sh
node cli/makefun.mjs grade-local --kit . --bot <path-to-this-repo> --driver process
```

The guardrails it must meet: a round trip of at least 0.01 SOL on 20 or
more coins, maximum drawdown at most 50%, and net PnL above 0 SOL.

## License

MIT — see [LICENSE](LICENSE).
