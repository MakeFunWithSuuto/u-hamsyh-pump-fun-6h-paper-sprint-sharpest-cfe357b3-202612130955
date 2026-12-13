# Pump.fun 6h Paper Sprint Trading Bot

[![Competition](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/competitions/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![Rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/MakeFunWithSuuto/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3-202612130955/rank.svg)](https://make.fun/competitions/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![Reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/MakeFunWithSuuto/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3-202612130955/reward.svg)](https://make.fun/competitions/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

Autonomous deterministic trading bot for [Pump.fun 6h Paper Sprint: Sharpest Trading Bot Wins](https://make.fun/competitions/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3) (`agent-fun/replay/v2`, Node 22).

## Architecture

- `main.ts`: Entrypoint connecting the strategy engine to `vendor/makefun-bot.ts`.
- `strategy.ts`: Causal Crowd Absorption entry (broad retail demand absorbing whale/dev distribution with low holder concentration), Proof-Band Hammer Pyramiding with a thresholded drawdown brake, convexity-adjusted stop loss, profit lock, trailing stop, pre-graduation door harvesting, latency-safe sell sizing, and guardrail round-trip pacing.
- `vendor/makefun-bot.ts`: Official `agent-fun/replay/v2` SDK shim.

## Local Verification

```bash
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```
