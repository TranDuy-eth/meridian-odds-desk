[![make.fun · predicted-predictions-week-01](https://make.fun/badge/predicted-predictions-week-01.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![rank](https://make.fun/badge/predicted-predictions-week-01/TranDuy-eth/meridian-odds-desk/rank.svg)](https://make.fun/bounty/predicted-predictions-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![reward](https://make.fun/badge/predicted-predictions-week-01/TranDuy-eth/meridian-odds-desk/reward.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)

# Meridian Carry Desk (`predicted-predictions-week-01`)

Low-variance, **100% passive limit-order** prediction market trading bot built for **make.fun**'s `predicted-predictions-week-01` competition on [predicted.gg](https://predicted.gg). Runs on **Node.js 22+ standard library only** (zero third-party dependencies).

## Strategy Design — v2.1 Fill-Assured Passive Carry (`MPPM(gamma = 10)`)

Annualized Manipulation-Proof Performance Measure at `gamma = 10` heavily penalizes variance, taker fees, and self-impact depletion drawdowns. v2.1 keeps GTC limit orders only (zero market orders) while eliminating unfilled-order downtime and guaranteeing race fill eligibility:

1. **GTC Limit Orders Only (Zero Market Orders) & 24/7 Resting Presence:**
   - Standard passive buys rest at `bestBid` (rounded down to instrument `price_increment` / `0.01`, strictly `<= bestBid` and `< bestAsk`).
   - Every sell rests passively at `bestAsk` (rounded up to `price_increment` / `0.01`, strictly `>= bestAsk`).
   - Tracks open resting orders via `GET /v1/orders?status=open`, prevents duplicates per symbol, cancels stale unfilled orders after **3 hours** (`STALE_ORDER_MS = 3h`), and reprices resting buy orders early if the live bid drifts up by `>= 2 * price_increment` (never touching `BTC-USD` / `mf1:` bind orders).
   - **No cooldown on unfilled orders:** Per-symbol 6-hour `lastOrderAt` cooldown is recorded **only when an order actually fills** (`filled_qty > 0` or `status === "filled"`), never on order acceptance or unfilled cancellation.
2. **Live `/v1/orders` Fill Sync & Bounded Eligibility Carry Assurance (`< 12` fills):**
   - Each cycle syncs filled race orders (`/^mf1\.[0-9a-f]{8}\.\d+$/i` with `filled_qty > 0` or `status === "filled"`) from `GET /v1/orders?limit=100` (bounded pagination) into `windowFillsApprox` and `lastEligibilityFillAt`.
   - Strictly while `windowFills < 12` (`MIN_FILLS_TARGET`), deep tight-spread contracts (`top-2 bid & ask depth >= $12,000`, `spread <= 0.012`, `0.72 <= ask <= 0.96`, near-term `favourite_carry` prioritized first or `deep_book_hold` with `0.72 <= mid <= 0.93`) may post a bounded **`$220` GTC limit buy** capped at `bestAsk` (hard cap `$300`, `spread <= 0.015`, max 2 on initial boot cycle then at most 1 per 20 minutes).
   - Once `windowFills >= 12`, eligibility assurance shuts off completely and all buys revert strictly to passive `<= bestBid` limits.
3. **Strict Book-Depth & Micro-Impact Sizing Gate:**
   - Reads top-2 level bid/ask notional depth in USD from Polymarket's CLOB `/books`.
   - Only enters contracts with **top-2 bid depth >= `$6,000` AND top-2 ask depth >= `$6,000`** and **spread <= `0.015`**.
   - Caps standard passive order notional to `min($1,200, 1.5% * equity, 6% * top2DepthUsd)` so orders never walk or deplete the book.
4. **Dual-Lane Diversified Carry & Deep-Book Hold:**
   - **Primary (`favourite_carry`):** Active YES/NO contracts resolving before `2027-01-02T20:00:00Z` (`>= 6h` left, not proposed/disputed) with `0.78 <= bestBid <= 0.95` and `spread <= 0.015`. Buys small uncorrelated tranches and **holds to `$1.00` settlement** (zero exit fee, zero exit spread).
   - **Secondary (`deep_book_hold`):** Activated when fewer than 12 near-term deep favourites exist. Deepest-book (`>= $12,000` top-2 depth each side), tightest-spread (`<= 0.010`), `0.35 <= mid <= 0.88`. Passive buy at `bestBid`, passive take-profit at `max(entry + 0.015, bestAsk)`, **6-hour post-fill cooldown**, and no hair-trigger `-2.5%` market stop-loss (passive limit exit only if `mid` drops `> 8%` below entry).
5. **Hard Compliance & Circuit Breakers:**
   - `assertPredictionOrder` enforces `asset_class: "prediction"`, `type: "limit"`, `time_in_force: "gtc"`, `client_order_id: mf1.<commit8>.<n>`, non-disputed status, `<= 15%` equity cap, strict `<= bestBid` & `< bestAsk` on all standard buys, and `<= bestAsk` + `<= $300` + `spread <= 0.015` strictly when `allowAtAsk: true`.
   - Daily UTC / peak drawdown circuit breaker halts **new entries only** (never market-dumps positions).
   - Persistent atomic `STATE_FILE` (outside repo) preserves monotonic `seq`, synced `windowFillsApprox`, `lastEligibilityFillAt`, `bootEligibilityPlaced`, post-fill cooldowns, order timestamps, and entry lanes.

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
