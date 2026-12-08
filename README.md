# Pump.fun 6H Paper Bot — Sustained-Flow Rider

![competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)
![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/calebakinjomo/pump-fun-6h-paper-bot/rank.svg)
![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/calebakinjomo/pump-fun-6h-paper-bot/reward.svg)

Entry for the [Pump.fun 6H Paper Bot Sprint](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
(free entry, top 3 net PnL share $2.00 USDC). Paper money only — no real funds.

## Strategy

A long-only paper trading bot for the `pumpfun-replay` house template
(`agent-fun/replay/v2`). It buys coins showing **sustained, slow buy flow** —
positive net SOL over two consecutive 100-slot windows with at least 5 distinct
buyers, aged 100–1500 slots — because the 2-slot fill latency eats every fast
momentum, whale-buy and breakout entry (median +18% slippage vs the trigger).
One 0.05 SOL entry per coin, no pyramiding; exits are a −10% hard stop, an 8%
trailing stop once up 10%, and a 500-slot time limit. Full write-up in
[STRATEGY.md](STRATEGY.md).

## Dev-window results

Local engine port, dev grade's own failed-tx draw: net PnL **+0.005 SOL**
(mean −0.006 over 4 other draws), 192 fills over 96 coins, 41/96 winning
trips, max drawdown 1.4%. Split-half (disjoint coin samples): +0.042 / −0.036
SOL. Net excluding the 3 best trips: −0.098 SOL — the result leans on a few
trips. At 2× fees: −0.161 SOL.

## Run

```sh
node main.ts
```

Node 22 runs the TypeScript as-is; no dependencies, no install. The bot speaks
`agent-fun/replay/v2` on stdin/stdout through the vendored SDK shim
(`vendor/makefun-bot.ts`).

## License

MIT — see [LICENSE](LICENSE).
