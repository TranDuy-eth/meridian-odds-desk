[![make.fun · predicted-predictions-week-01](https://make.fun/badge/predicted-predictions-week-01.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![rank](https://make.fun/badge/predicted-predictions-week-01/TranDuy-eth/meridian-odds-desk/rank.svg)](https://make.fun/bounty/predicted-predictions-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![reward](https://make.fun/badge/predicted-predictions-week-01/TranDuy-eth/meridian-odds-desk/reward.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)

# Meridian Odds Desk (`predicted-predictions-week-01`)

Low-variance prediction market trading bot built for **make.fun**'s `predicted-predictions-week-01` competition on [predicted.gg](https://predicted.gg). Runs on **Node.js 22+ standard library only** (zero third-party dependencies).

## Strategy Design — Optimized for `MPPM(gamma = 10)`

Annualized Manipulation-Proof Performance Measure at `gamma = 10` heavily penalizes daily return variance (`(gamma / 2) * sigma^2 = 5 * sigma^2`) and left-tail drawdowns:

1. **Resolution-Risk Avoidance:** Filters strictly to open, liquid Polymarket YES contracts resolving at least **14 days** out (`endDate > now + 14d`), avoiding binary jump-to-0/1 resolution shocks inside the 7-day race window.
2. **Liquidity & Uncorrelated Diversification:** Selects top 8–10 contracts with mid probability in `[0.20, 0.80]`, tight bid-ask spreads (`<= 0.03`), and event-prefix deduplication so positions do not cluster on the same underlying question.
3. **Low-Variance Mean-Reversion + Cash Buffer:** Keeps **65%+ of equity in cash** (`MAX_TOTAL_EXPOSURE_FRAC = 0.35`, `3%–5%` volatility-scaled tranches per contract). Enters on controlled `-1.2%` to `-2.5%` dips below the rolling 20-bar EWMA, trims/takes profit at `+1.5%` to `+3.0%`, and enforces trailing stops plus a `-2.5%` hard stop-loss.
4. **Min-Fills Assurance (`window_fills >= 10`):** On Day 1, smoothly enters small diversified starter tranches (`2%–3%` equity) across 5–6 uncorrelated liquid contracts and trims on micro-rebalances to lock `>= 10` valid tagged prediction fills early with minimal spread drag.
5. **Hard Compliance & Circuit Breakers:**
   - `assertPredictionOrder` rejects any order not targeting `asset_class: "prediction"`, missing valid `mf1.<commit8>.<n>` tags, or exceeding `15%` equity per order.
   - Daily UTC drawdown circuit breaker (`-1.5%`) and peak-to-trough breaker (`-3.0%`) flatten risk until the next UTC day.
   - Persistent atomic `STATE_FILE` (outside repo) preserves monotonic `seq` counters, cost basis, rolling volatility, and circuit-breaker state across restarts.

## Repository Layout

- `main.ts` — Offline sandbox entrypoint (copies `/bot/PREDICTED.json` to `/output/PREDICTED.json` deterministically, zero network or secrets).
- `PREDICTED.json` — Bind-by-receipt file linking the agent handle, resting `BTC-USD` bind order, and signed predicted.gg receipt.
- `node/bind.mjs` — Bind-by-receipt helper (`mf1:<base32>` nonce).
- `node/bot.mjs` — Live prediction-market trading bot (supports `--dry-run` and `ONCE=1`).
- `node/package.json` — ESM package manifest (zero dependencies).

## Usage (Local / Live Infrastructure)

Never commit API keys or state files. Pass credentials via environment variables:

```bash
# Dry-run quote discovery & sizing check (no API key required)
node --no-warnings node/bot.mjs --dry-run

# Live race execution
CT_API_KEY=<your-key> RACE_COMMIT8=<8-hex-sha> node --no-warnings node/bot.mjs
```
