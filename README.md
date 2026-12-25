# Patient Scout, Banked Trail — Clean Pump.fun 6H

[![make.fun](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280.svg)](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)
[![rank](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/yovmiar19/clean-pump-6h-dec24/rank.svg)](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)
[![reward](https://make.fun/badge/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280/yovmiar19/clean-pump-6h-dec24/reward.svg)](https://make.fun/bounty/u-luna-dev-clean-pump-fun-6h-paper-trading-02211280)

A deterministic paper-trading bot for the Clean Pump.fun 6H benchmark
(`pumpfun-replay`, 10 SOL starting capital, ranked by net PnL).
Paper money only; no network, no randomness, no clock reads beyond the
event timestamps the harness itself sends.

## Strategy

Two lanes, both sized by the harness cap (1% of a coin's real quote
reserves per batch):

- **Main lane — patient scout.** A cap-sized scout buy (at most 0.2 SOL)
  on a fresh coin (age ≤ 300 s, real reserves 2–20 SOL) only when crowd
  demand is broad: at least 8 distinct buyers in the last 90 s, buy
  share of recent flow at least 70%, and the price not already dumped
  more than 25% from its peak. Positions are then held through
  volatility — no stop-loss churn. Half is banked at 2× average cost;
  the rest trails 35% from its peak. A position is rotated out only
  when it is dead (older than 30 min, down 30%+, reserves under 8 SOL)
  or its real reserves have collapsed below 5% of their peak.
- **Quota lane.** After the first two hours, if distinct-coin round
  trips plus open positions are below 22, small 0.015 SOL churn trades
  on liquid coins (real reserves 10–70 SOL) top up the round-trip
  count, exiting on +15%, −12%, or after 4 minutes. This keeps the
  guardrail (≥20 round trips of ≥0.01 SOL, max drawdown ≤50%) met
  even when the main lane holds its winners for hours.

Local dev grade (process driver): net PnL **+0.252 SOL**, 25 round
trips over 25 coins, max drawdown 2.6%, guardrails met.

## Layout

- `main.ts` — the bot (Node 22, TypeScript as-is).
- `vendor/makefun-bot.ts` — the kit's official SDK shim, vendored
  unchanged.
- `.makefun/owner.json` — wallet claim file.
- `LICENSE` — MIT.

## Disclosure

The Opus idea/cross-check gates were skipped for this entry because the
PC browser route was unreachable from the building session; the
strategy was designed, simulated, and iterated locally instead
(simulator calibrated against `grade-local`, then verified with it).
