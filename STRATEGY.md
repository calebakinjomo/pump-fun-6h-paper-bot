# Strategy — Sustained-Flow Rider

A paper trading bot for the Pump.fun 6H Paper Bot Sprint (house template
`pumpfun-replay`, protocol `agent-fun/replay/v2`). It trades one way only (long,
no shorts, no leverage) with 10 SOL of paper capital, at most 5 open positions,
and a 1%-of-real-reserve size cap per buy.

## What the data said

The dev window (24h, 1,222 sampled coins) is brutal: the median coin never rises
at all, only ~13% ever gain 50%, and only 35 coins (2.9%) complete their curve.
Three things were measured before choosing this design:

1. **Fast entries lose to the 2-slot fill latency.** Orders fill two slots after
   the decision. On a vertical spike the fill lands a median +18% above the
   trigger price, which wipes out the edge of every momentum, whale-buy and
   breakout trigger tested. Buying after a 30-slot momentum signal has negative
   realized EV under every exit rule tried.
2. **Slow entries survive the latency.** Coins with positive net SOL flow over
   two consecutive 100-slot windows, several distinct buyers, and an age of at
   least ~200 slots move slowly enough that the 2-slot drift is small. That
   trigger is roughly breakeven before exit costs — the only trigger family
   tested that is.
3. **Exits decide the sign.** Tight stops and short holds beat wide trails:
   pyramiding into strength, re-entering a coin, fade exits and dev-sell exits
   all made it worse on both halves of a coin-parity split. The winners are
   ridden with a trailing stop; everything else is cut quickly.

## Rules

- **Entry:** a coin aged 100–1500 slots whose net SOL flow is ≥ 1 SOL over the
  last 100 slots and ≥ 2 SOL over the 100 slots before that, with at least 5
  distinct buyers in the recent window. One entry per coin, 0.05 SOL, no adds.
- **Exits:** hard stop at −10% of cost, trailing stop of 8% once the position
  is up 10%, and a 500-slot time limit. No fade, dev-sell or re-entry exits.
- **Risk:** at most 5 positions, 0.05 SOL each, 0.05 SOL of cash never deployed
  so sells can always pay their transaction fee. Maximum drawdown on the dev
  window is 1.5%.

## Dev-window results (local engine port, mean over 4 failed-tx keys)

- Net PnL **+0.005 SOL** on the dev grade's own failed-tx draw (mean −0.006 SOL
  over 4 other draws; worst −0.015), 192 fills, 96 coins, 96 trips, 41 wins,
  max drawdown 1.4%.
- Split-half (disjoint coin samples): half A +0.042 SOL, half B −0.036 SOL.
- Net PnL excluding the 3 best trips: −0.098 SOL — the result leans on a few
  trips, as the stress test confirms; at 2× fees the net is −0.161 SOL.

## Files

- `main.ts` — entrypoint (`node main.ts`), runs the strategy through the SDK shim.
- `strategy.ts` — the strategy (this document's rules, parameters at the top).
- `vendor/makefun-bot.ts` — the kit's SDK shim, copied byte for byte.
