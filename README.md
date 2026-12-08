# Crowd-Filtered Pullback Ladder

[![Competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![Rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/dewikagura/pump-fun-6h-paper-bot-sprint/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![Reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/dewikagura/pump-fun-6h-paper-bot-sprint/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

Deterministic paper-trading bot for the
[Pump.fun 6H Paper Bot Sprint](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
on [make.fun](https://make.fun). It trades 10 SOL of paper money on a 6-hour
pump.fun bonding-curve replay, ranked by net PnL.

## The strategy

A curve that ran up and then pulled back 30–45% from its recent high is only
worth buying when the crowd is still stepping in. Every entry must pass the
crowd filter on the last 12 trades: at least 6 buys, from at least 4 distinct
buyers, with buy-side dominance, a sell share of volume at most 45%, the most
recent trade a buy, and the crowd not fading (recent-half buys at least
older-half buys). A dip with no live crowd behind it is a falling knife, not
a pullback.

Entries are small on purpose (survival-first): the first tranche is 0.05 SOL
and a position never exceeds 0.10 SOL (2.0x the first tranche), so each coin
risks little and fees bite less per trade. Entries ladder in tranches at
deeper dips — a second tranche 8% below the first entry, a third 16% below —
each only while the crowd filter still passes. Exits happen on a partial
recovery of the dip (half the gap back to the recent high), a 15% take profit,
a 12% hard stop, or a 900-slot staleness limit. A coin that stops out is never
re-entered (stop-once-up). A global equity circuit breaker halts new entries
after a 15% peak-to-current drawdown once 10 round trips are banked, so a
window that punishes everyone becomes a smallest-bleed game instead of a
blowout.

Everything is a pure function of the batches the harness sends: no clock, no
randomness, no I/O — the two graded executions produce byte-identical action
logs.

## How it works

`main.ts` (Node 22, TypeScript run as-is, no dependencies) wires the
strategy in `strategy.ts` to the vendored harness shim in
`vendor/agentfun-bot.ts`.

```sh
node cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```

## License

MIT — see [LICENSE](LICENSE).
