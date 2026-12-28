[![make.fun · predicted-predictions-week-01](https://make.fun/badge/predicted-predictions-week-01.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![rank](https://make.fun/badge/predicted-predictions-week-01/TranDuy-eth/meridian-odds-desk/rank.svg)](https://make.fun/bounty/predicted-predictions-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![reward](https://make.fun/badge/predicted-predictions-week-01/TranDuy-eth/meridian-odds-desk/reward.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)

# Meridian Carry Desk (`predicted-predictions-week-01`)

Low-variance, **100% passive limit-order** prediction market trading bot built for **make.fun**'s `predicted-predictions-week-01` competition on [predicted.gg](https://predicted.gg). Runs on **Node.js 22+ standard library only** (zero third-party dependencies).

## Strategy Design — v2 Passive Carry (`MPPM(gamma = 10)`)

Annualized Manipulation-Proof Performance Measure at `gamma = 10` heavily penalizes variance, taker fees, and self-impact depletion drawdowns. v2 replaces market orders and hair-trigger stop-losses with passive liquidity provision and hold-to-settlement carry:

1. **100% Passive GTC Limit Orders (Zero Market Orders):**
   - Every buy rests passively at `bestBid` (rounded down to instrument `price_increment` / `0.01`, strictly `<= bestBid` and `< bestAsk`).
   - Every sell rests passively at `bestAsk` (rounded up to `price_increment` / `0.01`, strictly `>= bestAsk`).
   - Tracks open resting orders via `GET /v1/orders?status=open`, prevents duplicates per symbol, and cancels stale unfilled orders after **15 minutes** via `DELETE /v1/orders/<id>` (never touching `BTC-USD` / `mf1:` bind orders).
2. **Strict Book-Depth & Micro-Impact Sizing Gate:**
   - Reads top-2 level bid/ask notional depth in USD from Polymarket's CLOB `/books`.
   - Only enters contracts with **top-2 bid depth >= `$6,000` AND top-2 ask depth >= `$6,000`** and **spread <= `0.015`**.
   - Caps every single order notional to `min($1,200, 1.5% * equity, 6% * top2DepthUsd)` so orders never walk or deplete the book.
3. **Dual-Lane Diversified Carry & Deep-Book Hold:**
   - **Primary (`favourite_carry`):** Active YES/NO contracts resolving before `2027-01-02T20:00:00Z` (`>= 6h` left, not proposed/disputed) with `0.78 <= bestBid <= 0.95` and `spread <= 0.015`. Buys small uncorrelated passive tranches and **holds to `$1.00` settlement** (zero exit fee, zero exit spread).
   - **Secondary (`deep_book_hold`):** Activated when fewer than 12 near-term deep favourites exist. Deepest-book (`>= $12,000` top-2 depth each side), tightest-spread (`<= 0.010`), `0.35 <= mid <= 0.88`. Passive buy at `bestBid`, passive take-profit at `max(entry + 0.015, bestAsk)`, **6-hour per-symbol cooldown**, and no hair-trigger `-2.5%` market stop-loss (passive limit exit only if `mid` drops `> 8%` below entry).
4. **Hard Compliance & Circuit Breakers:**
   - `assertPredictionOrder` enforces `asset_class: "prediction"`, `type: "limit"`, `time_in_force: "gtc"`, `client_order_id: mf1.<commit8>.<n>`, passive non-crossing prices, non-disputed status, and `<= 15%` equity cap.
   - Daily UTC / peak drawdown circuit breaker halts **new entries only** (never market-dumps positions).
   - Persistent atomic `STATE_FILE` (outside repo) preserves monotonic `seq`, per-symbol cooldowns, order timestamps, and entry lanes.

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
