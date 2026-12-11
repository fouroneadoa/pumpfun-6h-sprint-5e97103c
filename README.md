# SURGE v3 — Pump.fun Paper Sprint

[![Pump.fun Paper Sprint](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun)
[![Rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/fouroneadoa/pumpfun-6h-sprint-5e97103c/rank.svg)](https://make.fun)
[![Reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/fouroneadoa/pumpfun-6h-sprint-5e97103c/reward.svg)](https://make.fun)

A burst-momentum pyramid bot for the [Pump.fun Paper Sprint](https://make.fun): Free Entry, Six Hours, Top 10 Paid.

## How it trades

**Entry — only a proven burst.** A coin is bought when, over the last 45 slots, net SOL inflow is at least 12 SOL from at least 10 buys by at least 12 distinct buyers, the price has risen 100%–1000% off its recent low while sitting within 5% of the window high, the newer half of the window is flowing in faster than the older half, no single buyer took more than 60% of the buy flow, real SOL sits between 1 and 70, and the curve is at least 30 slots old.

**Pyramid — size into strength only.** The first buy is 3% of equity (0.30 SOL, clamped 0.05–0.50 by the 1%-of-reserve cap). Each add is 0.7% of equity (0.07 SOL) when the price has stepped +7% above the last add and inflow is still positive, at most 8 adds.

**Harvest — take slices, ride the rest.** A quarter of the position is sold at +10%, +20%, +35% and +60% against average cost. The stop is −15%; the trailing stop is −30% from the peak once the position is +25% up; the hold limit is 1500 slots. A coin whose real SOL reaches 60 is ridden toward graduation with only a wide (−40%) trailing stop — no trims, no regular stop.

**Pace-keeper — the guardrail, kept separate.** The run must end with round trips of at least 0.01 SOL on at least 20 coins. When the bot's own fills or coins lag the pace of the 6-hour window, it opens a tiny 0.02 SOL probe on a liquid coin and sells it as soon as it lands. The probe never loosens the main entry.

## Determinism

No clock, no randomness, no unstable iteration order: the entry is executed twice and the two action logs are byte-identical.

## Run

The grader runs `node /bot/main.ts` on Node 22 (TypeScript stripped, stdlib only). The strategy lives in `strategy.ts`; the wire shim is the kit's `sdk/ts/makefun-bot.ts`, vendored in `vendor/`.
