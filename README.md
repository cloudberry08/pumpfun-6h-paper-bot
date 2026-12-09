# Pump.fun 6H Paper Bot Sprint

![Bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)
![Rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/cloudberry08/pumpfun-6h-paper-bot/rank.svg)
![Reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/cloudberry08/pumpfun-6h-paper-bot/reward.svg)

A deterministic paper-trading bot for make.fun's `pumpfun-replay` template (`pumpfun-forward-6h`, ranked by `net_pnl`), entered for the [Pump.fun 6H Paper Bot Sprint](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8) bounty.

## Strategy: sniper-plus

- **Enter early, on clean launches only.** A curve qualifies in its first 90 slots when at least 6 distinct non-creator wallets bought in, non-creator net inflow is at least 2 SOL, and the price is up at least 3% from creation. The creator's own buy is excluded from every flow stat, and the curve is skipped when the creator's buy dominates early volume or the creator has sold.
- **Start small, pyramid into strength.** First buy 0.15 SOL; adds of 0.5 SOL only when the price steps 25% above the last buy and real inflow is still coming in, up to 2.5 SOL per position.
- **Take half off fast, ride the rest.** When a position is up 150%, half is sold; the remainder rides with a 35% trailing stop armed at +100%.
- **Cut losers.** 30% stop-loss, exit on creator sell, 900-slot hold limit.
- **Never go broke.** A 0.05 SOL cash reserve is never spent on buys, so an exit sell can always pay its tx fee. Guardrail probes keep the run above 20 coins.

## Dev-window results (kit sample, 1222 mints, 24h dev window)

Verified with the kit's own grader (`grade-local --driver process`, result
`7aac9698…`):

- Net PnL **-1.97 SOL** (-19.7%), 62 round trips over 62 coins, 159 fills, win rate 11.3%.
- **Guardrails: all pass.** Max drawdown 0.223 (limit 0.50), 62 distinct mints (min 20), all 62 round trips ≥ 0.01 SOL. `compliant: true`.
- The 24h dev window is 4x longer than the 6h final window, so the full-window net understates the final-window profile. On 6h slices of the same data the same bot scores **-1.67 / +0.79 / +3.37 SOL** with max drawdown 0.22 — the last slice caught two completers (+3.65 / +3.40 SOL). The final window is fresh 6h data, where this profile is a bet on catching its completers.
- Benchmarks on the same 24h window: house momentum pilot -9.39 SOL (drawdown 0.95, non-compliant), house sniper pilot -0.49 SOL, early-entry v1 -9.78 SOL, completion-rider v2 -9.01 SOL (both non-compliant). The shipped version trades less upside for guaranteed guardrail compliance plus a real shot at the final window's completers.
- Key design fix found in testing: a bot that spends its last cash cannot pay the tx fee on its exit sells, so the exit fails forever and the position bleeds to zero. A 0.05 SOL cash reserve plus the drawdown breaker prevent that death spiral (rejects fell from ~21,000 to 5).

## Run

The grader runs `node /bot/main.ts` (Node 22, TypeScript stripped natively). No dependencies, no network, no randomness, no clock reads — deterministic by construction.

## License

MIT — see LICENSE.
