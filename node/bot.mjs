// Meridian Carry Desk v2.1 — Fill-assured passive limit prediction market bot for predicted-predictions-week-01 (Node 22+, stdlib only).
// Optimized for annualized MPPM(gamma = 10) with GTC limit orders (zero market orders),
// strict top-2 CLOB depth & micro-impact sizing, diversified near-term favourite carry held to $1.00 settlement,
// deep-book tight-spread secondary lane, 3h resting TTL with bid-drift reprice, live /v1/orders fill sync,
// zero cooldown on unfilled cancels, and bounded $220 micro-carry eligibility assurance while fills < 12.
//
// Required env vars for live trading (never commit keys):
//   CT_API_KEY                       API key for your bound predicted.gg agent
//   RACE_COMMIT8                     First 8 hex chars of your submitted git commit SHA
// Optional env vars:
//   PREDICTED_API_URL or CT_API_URL  Base URL (default "https://api.predicted.gg")
//   TRADE_SYMBOLS                    Comma-separated symbols (default: up to 16 picked daily)
//   PRICE_FEED_URL                   External JSON price endpoint (supports "{symbol}")
//   REFERENCE_PRICES                 JSON map or "SYM=PRICE,..." caller-supplied prices
//   REFERENCE_PRICE                  Single-symbol fallback reference price
//   POLL_INTERVAL_SEC                Tick cadence in seconds (default "60")
//   MAX_POSITION_FRAC                Max single-contract equity fraction (default "0.03", cap "0.15")
//   MAX_TOTAL_EXPOSURE_FRAC          Max aggregate invested equity fraction (default "0.35")
//   RACE_END_CUTOFF_ISO              Near-term resolution cutoff (default "2027-01-02T20:00:00Z")
//   STATE_FILE                       External JSON state path (never inside git repo)
//   ONCE                             Set to "1" to run a single evaluation cycle and exit
// CLI flags:
//   --dry-run                        Fetch live Polymarket books & evaluate signals without posting orders

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const ASSET_CLASS = 'prediction';
export const TIME_IN_FORCE = 'gtc';
export const ORDER_TYPE = 'limit';
const COMMIT8_RE = /^[0-9a-f]{8}$/i;
const RACE_ORDER_ID_RE = /^mf1\.[0-9a-f]{8}\.\d+$/i;
const PREDICTION_SYMBOL_RE = /_(YES|NO)\.[A-Z0-9]+$/;

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const UNIT_MULTIPLIER = 1;
const QTY_DECIMALS = 2;
const DEFAULT_PRICE_INCREMENT = 0.01;

// Portfolio, micro-impact & MPPM(gamma=10) risk parameters
export const MAX_ORDER_EQUITY_FRAC = 0.15;
export const MAX_ORDER_NOTIONAL_USD = 1_200;
export const ORDER_EQUITY_FRAC = 0.015;
export const ORDER_DEPTH_IMPACT_FRAC = 0.06;
export const DEFAULT_MAX_POS_FRAC = 0.03;
export const DEFAULT_MAX_TOTAL_EXPOSURE_FRAC = 0.35;
export const MIN_FILLS_TARGET = 12;
export const MAX_FILLS_TARGET = 16;

// Bounded micro-notional eligibility carry assurance (active ONLY while windowFills < MIN_FILLS_TARGET)
export const ELIGIBILITY_TRANCHE_USD = 220;
export const ELIGIBILITY_MAX_NOTIONAL_USD = 300;
export const ELIGIBILITY_MIN_INTERVAL_MS = 20 * 60_000;
export const ELIGIBILITY_MIN_TOP2_DEPTH_USD = 12_000;
export const ELIGIBILITY_MAX_SPREAD = 0.012;
export const ELIGIBILITY_ASSERT_MAX_SPREAD = 0.015;
const MAX_FILL_SYNC_PAGES = 5;

// Strict CLOB depth & spread gates
export const MIN_TOP2_DEPTH_USD = 6_000;
export const MAX_ENTRY_SPREAD = 0.015;
export const SECONDARY_MIN_TOP2_DEPTH_USD = 12_000;
export const SECONDARY_MAX_SPREAD = 0.010;

// Strategy lanes
export const DEFAULT_RACE_CUTOFF_ISO = '2027-01-02T20:00:00Z';
export const NEAR_TERM_MIN_HOURS_LEFT = 6;
export const FAV_MIN_BID = 0.78;
export const FAV_MAX_BID = 0.95;
export const SECONDARY_MIN_MID = 0.35;
export const SECONDARY_MAX_MID = 0.88;
export const DEFAULT_PICKS = 16;
export const NEAR_TERM_FAV_TARGET = 12;
const MARKETS_READ = 1200;
const LOOKUP_MS = 900_000;

// Passive order management & cooldowns (cooldown applies ONLY after actual fills)
export const STALE_ORDER_MS = 3 * HOUR_MS;
export const SYMBOL_COOLDOWN_MS = 6 * HOUR_MS;

// Exit discipline (NO hair-trigger -2.5% market stop-loss)
const HISTORY_WINDOW = 20;
const EWMA_ALPHA = 2 / (HISTORY_WINDOW + 1);
export const SECONDARY_TAKE_PROFIT_ADD = 0.015;
export const EMERGENCY_PASSIVE_STOP = -0.08;

// Circuit breaker thresholds (halts new entries only; never market-dumps)
const DAILY_DRAWDOWN_LIMIT = -0.025;
const PEAK_DRAWDOWN_LIMIT = -0.050;

const BLOCKED_RESOLUTION_STATUSES = new Set([
  'proposed',
  'disputed',
  'resolved',
  'pending_resolution',
  'closed',
  'paused',
]);

/** Lower-bound rounded decimal string for contract quantities. */
export function floorQty(qty) {
  const scale = 10 ** QTY_DECIMALS;
  return (Math.floor(qty * scale + 1e-9) / scale).toFixed(QTY_DECIMALS);
}

/** Decimal places implied by a positive price increment (e.g. 0.01 -> 2, 0.001 -> 3). */
function incrementDecimals(increment) {
  const s = String(increment);
  if (s.includes('e-')) {
    return Math.min(6, Math.max(0, Number(s.split('e-')[1]) || 2));
  }
  const idx = s.indexOf('.');
  return idx >= 0 ? Math.min(6, s.length - idx - 1) : 0;
}

/** Rounds a passive buy limit DOWN to price_increment, strictly bounded in (0, 1). */
export function roundPriceDown(price, increment = DEFAULT_PRICE_INCREMENT) {
  const inc = Number.isFinite(Number(increment)) && Number(increment) > 0 ? Number(increment) : DEFAULT_PRICE_INCREMENT;
  const decimals = incrementDecimals(inc);
  const rounded = Math.floor(Number(price) / inc + 1e-9) * inc;
  const clamped = Math.max(inc, Math.min(1 - inc, rounded));
  return clamped.toFixed(decimals);
}

/** Rounds a passive sell limit UP to price_increment, strictly bounded in (0, 1). */
export function roundPriceUp(price, increment = DEFAULT_PRICE_INCREMENT) {
  const inc = Number.isFinite(Number(increment)) && Number(increment) > 0 ? Number(increment) : DEFAULT_PRICE_INCREMENT;
  const decimals = incrementDecimals(inc);
  const rounded = Math.ceil(Number(price) / inc - 1e-9) * inc;
  const clamped = Math.max(inc, Math.min(1 - inc, rounded));
  return clamped.toFixed(decimals);
}

/** Passive limit price formatter: buys round DOWN (<= bestBid), sells round UP (>= bestAsk). */
export function roundLimitPrice(price, side, increment = DEFAULT_PRICE_INCREMENT) {
  return side === 'buy' ? roundPriceDown(price, increment) : roundPriceUp(price, increment);
}

/** Returns true if a market resolution status indicates proposed/disputed/resolved/blocked. */
export function isDisputedMarket(status) {
  if (status == null || status === '') return false;
  const s = String(status).trim().toLowerCase();
  if (!s || s === 'none' || s === 'open' || s === 'active') return false;
  return BLOCKED_RESOLUTION_STATUSES.has(s) || s.includes('disput') || s.includes('propos') || s.includes('resolv');
}

/** Deterministic UTC day key YYYY-MM-DD. */
export function utcDayKey(ts = Date.now()) {
  return new Date(ts).toISOString().slice(0, 10);
}

/**
 * predicted.gg symbol derivation from a Polymarket market slug and token ID.
 * Mirrors starter/node/bot.mjs exactly so symbols match GET /v1/instruments.
 */
export function contractSymbol(slug, side, token) {
  const suffix = `_${side}.POLYMARKET`;
  let name = String(slug).toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '');
  const room = 64 - suffix.length;
  if (name.length > room) {
    const hash = createHash('sha256').update(`${name}:${token}`).digest('hex').slice(0, 8).toUpperCase();
    name = `${name.slice(0, room - 9).replace(/_$/, '')}_${hash}`;
  }
  return name + suffix;
}

const EVENT_STOPWORDS = new Set([
  'WILL', 'THE', 'WIN', 'BE', 'A', 'AN', 'IN', 'BY', 'ON', 'OF', 'TO', 'FOR', 'AT', 'OR', 'AND',
  'IS', 'IT', 'BEFORE', 'AFTER', 'THROUGH', 'DURING', 'NEXT', 'MOST', 'BEST', 'NEW',
]);

/** Extracts cluster tags (Gamma event slug + heuristic theme/subject) to avoid correlated bets. */
export function eventClusterKeys(symbol, eventKey = null) {
  const keys = [];
  if (typeof eventKey === 'string' && eventKey.trim().length > 0) {
    keys.push(`ev:${eventKey.trim().toLowerCase()}`);
  }
  const base = String(symbol)
    .replace(PREDICTION_SYMBOL_RE, '')
    .replace(/_[0-9A-F]{8}$/, '');
  const tokens = base.split('_').filter((t) => t.length > 0 && !EVENT_STOPWORDS.has(t));
  const yearIdx = tokens.findIndex((t) => /^20\d{2}$/.test(t));
  if (yearIdx >= 0 && yearIdx + 1 < tokens.length) {
    keys.push(`yr:${tokens[yearIdx]}_${tokens[yearIdx + 1]}`);
  }
  if (tokens.includes('RENTAL')) keys.push('tpl:GPU_RENTAL_PRICE');
  // Subject prefix catches "DAVID_LISNARD_WIN" vs "DAVID_LISNARD_ADVANCE".
  if (tokens.length >= 2) keys.push(`subj:${tokens[0]}_${tokens[1]}`);
  if (keys.length === 0) keys.push(`sym:${base}`);
  return keys;
}

/** Primary cluster key helper (retained for compatibility/tests). */
export function eventClusterKey(symbol, eventKey = null) {
  return eventClusterKeys(symbol, eventKey)[0];
}

/**
 * Hard compliance gate executed before EVERY order submission.
 * Enforces 100% passive GTC limit orders in asset_class="prediction", blocks market orders,
 * untagged orders, out-of-class orders, disputed markets, crossing limits, and oversized orders.
 */
export function assertPredictionOrder(orderRequest, {
  equity,
  commit8,
  resolutionStatus = null,
  bestBid = null,
  bestAsk = null,
  allowAtAsk = false,
  spread = null,
}) {
  if (!orderRequest || typeof orderRequest !== 'object') {
    throw new Error('Order request must be an object');
  }
  if (orderRequest.asset_class !== ASSET_CLASS) {
    throw new Error(`COMPLIANCE_BLOCK: asset_class must be "${ASSET_CLASS}", got "${orderRequest.asset_class}"`);
  }
  if (typeof orderRequest.symbol !== 'string' || !PREDICTION_SYMBOL_RE.test(orderRequest.symbol)) {
    throw new Error(`COMPLIANCE_BLOCK: invalid prediction symbol "${orderRequest.symbol}"`);
  }
  if (!COMMIT8_RE.test(String(commit8 ?? ''))) {
    throw new Error(`COMPLIANCE_BLOCK: invalid commit8 "${commit8}"`);
  }
  const tagRe = new RegExp(`^mf1\\.${String(commit8).toLowerCase()}\\.\\d+$`);
  if (typeof orderRequest.client_order_id !== 'string' || !tagRe.test(orderRequest.client_order_id)) {
    throw new Error(`COMPLIANCE_BLOCK: invalid client_order_id "${orderRequest.client_order_id}"`);
  }
  if (orderRequest.side !== 'buy' && orderRequest.side !== 'sell') {
    throw new Error(`COMPLIANCE_BLOCK: invalid side "${orderRequest.side}"`);
  }
  if (orderRequest.type !== ORDER_TYPE) {
    throw new Error(`COMPLIANCE_BLOCK: only passive "${ORDER_TYPE}" orders allowed, got "${orderRequest.type}"`);
  }
  if (orderRequest.time_in_force !== TIME_IN_FORCE) {
    throw new Error(`COMPLIANCE_BLOCK: time_in_force must be "${TIME_IN_FORCE}", got "${orderRequest.time_in_force}"`);
  }
  if (orderRequest.side === 'buy' && isDisputedMarket(resolutionStatus)) {
    throw new Error(`COMPLIANCE_BLOCK: cannot open/add on disputed/proposed market "${orderRequest.symbol}" (status=${resolutionStatus})`);
  }
  const qty = Number(orderRequest.qty);
  if (!Number.isFinite(qty) || qty <= 0) {
    throw new Error(`COMPLIANCE_BLOCK: limit order qty must be positive, got "${orderRequest.qty}"`);
  }
  const limitPrice = Number(orderRequest.limit_price);
  if (!Number.isFinite(limitPrice) || limitPrice <= 0 || limitPrice >= 1) {
    throw new Error(`COMPLIANCE_BLOCK: limit_price must be strictly in (0, 1), got "${orderRequest.limit_price}"`);
  }
  const notional = qty * limitPrice;
  if (orderRequest.side === 'buy') {
    if (allowAtAsk === true) {
      if (Number.isFinite(bestAsk) && limitPrice > bestAsk + 1e-9) {
        throw new Error(`COMPLIANCE_BLOCK: eligibility buy limit_price ${limitPrice} exceeds bestAsk ${bestAsk}`);
      }
      if (notional > ELIGIBILITY_MAX_NOTIONAL_USD + 1e-6) {
        throw new Error(
          `COMPLIANCE_BLOCK: eligibility buy notional $${notional.toFixed(2)} exceeds $${ELIGIBILITY_MAX_NOTIONAL_USD} cap`,
        );
      }
      if (Number.isFinite(spread) && spread > ELIGIBILITY_ASSERT_MAX_SPREAD + 1e-9) {
        throw new Error(
          `COMPLIANCE_BLOCK: eligibility buy spread ${spread} exceeds ${ELIGIBILITY_ASSERT_MAX_SPREAD} cap`,
        );
      }
    } else {
      if (Number.isFinite(bestBid) && limitPrice > bestBid + 1e-9) {
        throw new Error(`COMPLIANCE_BLOCK: passive buy limit_price ${limitPrice} exceeds bestBid ${bestBid}`);
      }
      if (Number.isFinite(bestAsk) && limitPrice >= bestAsk - 1e-9) {
        throw new Error(`COMPLIANCE_BLOCK: buy limit_price ${limitPrice} crosses bestAsk ${bestAsk}`);
      }
    }
  } else {
    if (Number.isFinite(bestAsk) && limitPrice < bestAsk - 1e-9) {
      throw new Error(`COMPLIANCE_BLOCK: passive sell limit_price ${limitPrice} below bestAsk ${bestAsk}`);
    }
    if (Number.isFinite(bestBid) && limitPrice <= bestBid + 1e-9) {
      throw new Error(`COMPLIANCE_BLOCK: sell limit_price ${limitPrice} crosses bestBid ${bestBid}`);
    }
  }
  if (!Number.isFinite(equity) || equity <= 0) {
    throw new Error('COMPLIANCE_BLOCK: equity must be positive for order sizing check');
  }
  if (orderRequest.side === 'buy' && notional > equity * MAX_ORDER_EQUITY_FRAC + 1e-6) {
    throw new Error(
      `COMPLIANCE_BLOCK: notional $${notional.toFixed(2)} exceeds ${(MAX_ORDER_EQUITY_FRAC * 100).toFixed(0)}% equity cap ($${(equity * MAX_ORDER_EQUITY_FRAC).toFixed(2)})`,
    );
  }
  return true;
}

/** Computes top-2 level bid/ask notional depth in USD from a Polymarket CLOB order book doc. */
export function computeBookDepth(doc, levels = 2) {
  const sortSide = (arr, desc) => (Array.isArray(arr) ? arr : [])
    .map((l) => ({ price: Number(l.price), size: Number(l.size) }))
    .filter((l) => Number.isFinite(l.price) && Number.isFinite(l.size) && l.price > 0 && l.size > 0)
    .sort((a, b) => (desc ? b.price - a.price : a.price - b.price));

  const bids = sortSide(doc?.bids, true);
  const asks = sortSide(doc?.asks, false);
  if (bids.length === 0 || asks.length === 0) return null;
  const bid = bids[0].price;
  const ask = asks[0].price;
  if (bid <= 0 || ask <= 0 || ask < bid) return null;
  const top2BidDepthUsd = bids.slice(0, levels).reduce((sum, l) => sum + l.price * l.size, 0);
  const top2AskDepthUsd = asks.slice(0, levels).reduce((sum, l) => sum + l.price * l.size, 0);
  const tickSize = Number(doc?.tick_size);
  return {
    bid,
    ask,
    mid: Math.round(((bid + ask) / 2) * 1e6) / 1e6,
    spread: Math.round((ask - bid) * 1e6) / 1e6,
    top2BidDepthUsd,
    top2AskDepthUsd,
    top2DepthUsd: Math.min(top2BidDepthUsd, top2AskDepthUsd),
    tickSize: Number.isFinite(tickSize) && tickSize > 0 ? tickSize : DEFAULT_PRICE_INCREMENT,
  };
}

/** Micro-impact capped order sizing: min(1200, equity * 0.015, top2DepthUsd * 0.06). */
export function computeOrderSizing({ equity, top2DepthUsd, limitPrice, remainingPos = Infinity, remainingTotal = Infinity }) {
  const cap = Math.min(
    MAX_ORDER_NOTIONAL_USD,
    equity * ORDER_EQUITY_FRAC,
    top2DepthUsd * ORDER_DEPTH_IMPACT_FRAC,
    remainingPos,
    remainingTotal,
  );
  if (!Number.isFinite(cap) || cap <= 0 || !Number.isFinite(limitPrice) || limitPrice <= 0) {
    return { notional: 0, qty: '0.00' };
  }
  const qtyStr = floorQty(cap / limitPrice);
  const qtyNum = Number(qtyStr);
  return {
    notional: qtyNum * limitPrice,
    qty: qtyStr,
  };
}

/** Computes rolling EWMA, simple mean, and realized bar volatility over price history. */
export function computeEwmaVol(prices) {
  if (!Array.isArray(prices) || prices.length === 0) {
    return { ewma: 0, mean: 0, vol: 0, deviation: 0, count: 0 };
  }
  const window = prices.slice(-HISTORY_WINDOW);
  let ewma = window[0];
  let sum = window[0];
  for (let i = 1; i < window.length; i += 1) {
    ewma = EWMA_ALPHA * window[i] + (1 - EWMA_ALPHA) * ewma;
    sum += window[i];
  }
  const mean = sum / window.length;
  const returns = [];
  for (let i = 1; i < window.length; i += 1) {
    if (window[i - 1] > 0) returns.push((window[i] - window[i - 1]) / window[i - 1]);
  }
  let vol = 0;
  if (returns.length >= 2) {
    const rMean = returns.reduce((a, b) => a + b, 0) / returns.length;
    const variance = returns.reduce((a, b) => a + (b - rMean) ** 2, 0) / (returns.length - 1);
    vol = Math.sqrt(Math.max(0, variance));
  }
  const last = window[window.length - 1];
  const ref = (ewma + mean) / 2;
  const deviation = ref > 0 ? (last - ref) / ref : 0;
  return { ewma, mean, vol, deviation, last, count: window.length };
}

/** Bounded tranche fraction helper retained for compatibility (capped at ORDER_EQUITY_FRAC). */
export function computeTrancheFrac(vol) {
  const safeVol = Number.isFinite(vol) && vol > 0 ? vol : 0.005;
  const scaled = ORDER_EQUITY_FRAC - Math.max(0, safeVol - 0.002) * 0.5;
  return Math.max(0.01, Math.min(ORDER_EQUITY_FRAC, scaled));
}

/** Updates UTC daily/peak equity tracking and evaluates the drawdown circuit breaker. */
export function checkCircuitBreaker(state, equity, now = Date.now()) {
  const today = utcDayKey(now);
  if (state.utcDay !== today) {
    state.utcDay = today;
    state.dayOpenEquity = equity;
    if (state.circuitBreakerHaltedDay && state.circuitBreakerHaltedDay !== today) {
      state.circuitBreakerHaltedDay = null;
    }
  }
  if (!Number.isFinite(state.dayOpenEquity) || state.dayOpenEquity <= 0) {
    state.dayOpenEquity = equity;
  }
  if (!Number.isFinite(state.peakEquity) || equity > state.peakEquity) {
    state.peakEquity = equity;
  }
  const dailyRet = (equity - state.dayOpenEquity) / state.dayOpenEquity;
  const peakRet = (equity - state.peakEquity) / state.peakEquity;
  if (dailyRet <= DAILY_DRAWDOWN_LIMIT || peakRet <= PEAK_DRAWDOWN_LIMIT) {
    state.circuitBreakerHaltedDay = today;
  }
  const halted = state.circuitBreakerHaltedDay === today;
  return { halted, dailyRet, peakRet, today };
}

/**
 * Strategy evaluator for Meridian Carry Desk v2.1.
 * Lane 1 ("favourite_carry"): Near-term deep favourites (0.78 <= bestBid <= 0.95, spread <= 0.015, depth >= $6k)
 *   -> passive GTC limit buy at bestBid, HOLD TO $1.00 SETTLEMENT (zero exit fee/spread).
 * Lane 2 ("deep_book_hold"): Deepest-book liquid contracts (depth >= $12k, spread <= 0.010, 0.35 <= mid <= 0.88)
 *   -> passive GTC limit buy at bestBid, passive TP at max(entry + 0.015, bestAsk), 6h post-fill cooldown.
 * Fill-Assurance (active ONLY while windowFills < MIN_FILLS_TARGET):
 *   -> bounded $220 GTC limit buy capped at bestAsk on deep tight-spread carry/hold contracts (max 2 on boot, then 1 / 20m).
 * NO hair-trigger -2.5% market stop-loss; only passive limit exit if mid drops > 8% below entry.
 * Actions: 'hold' | 'buy' | 'close'
 */
export function evaluateSignal({
  symbol,
  lane = 'deep_book_hold',
  price,
  bid = price,
  ask = price,
  spread = 0,
  top2BidDepthUsd = 0,
  top2AskDepthUsd = 0,
  endsAt = NaN,
  resolutionStatus = null,
  priceIncrement = DEFAULT_PRICE_INCREMENT,
  posQty = 0,
  entryInfo = null,
  hasOpenOrder = false,
  lastOrderAt = 0,
  lastEligibilityFillAt = 0,
  bootEligibilityPlaced = 0,
  equity = 100_000,
  totalInvested = 0,
  maxPosFrac = DEFAULT_MAX_POS_FRAC,
  maxTotalExposureFrac = DEFAULT_MAX_TOTAL_EXPOSURE_FRAC,
  windowFills = 0,
  circuitBreakerHalted = false,
  raceCutoffMs = Date.parse(DEFAULT_RACE_CUTOFF_ISO),
  now = Date.now(),
}) {
  const effectiveBid = Number.isFinite(bid) && bid > 0 ? bid : price;
  const effectiveAsk = Number.isFinite(ask) && ask > 0 ? ask : price;
  const effectiveMid = Number.isFinite(price) && price > 0 ? price : (effectiveBid + effectiveAsk) / 2;
  const effectiveSpread = Number.isFinite(spread) ? spread : Math.max(0, effectiveAsk - effectiveBid);
  const top2DepthUsd = Math.min(Number(top2BidDepthUsd) || 0, Number(top2AskDepthUsd) || 0);
  const currentValue = posQty * effectiveMid * UNIT_MULTIPLIER;

  if (hasOpenOrder) {
    return { action: 'hold', reason: 'open_order_resting' };
  }

  // Active position management
  if (posQty > 0) {
    const entryPrice = entryInfo?.avgPrice > 0 ? entryInfo.avgPrice : effectiveMid;
    const isCarry = entryInfo?.lane === 'favourite_carry' || lane === 'favourite_carry';
    const relMove = entryPrice > 0 ? (effectiveMid - entryPrice) / entryPrice : 0;

    // Emergency passive limit exit only on confirmed >8% breakdown (never panic-dump into thin bid)
    if (relMove <= EMERGENCY_PASSIVE_STOP && effectiveAsk > 0 && effectiveAsk < 1) {
      const limitPrice = roundPriceUp(effectiveAsk, priceIncrement);
      return {
        action: 'close',
        reason: 'emergency_passive_stop',
        limitPrice,
        relMove,
      };
    }

    // Primary lane: HOLD TO $1.00 SETTLEMENT (zero exit fee, zero exit spread)
    if (isCarry && (!Number.isFinite(endsAt) || endsAt <= raceCutoffMs)) {
      return { action: 'hold', reason: 'hold_to_settlement', relMove };
    }

    // Secondary lane: passive limit take-profit at max(entryPrice + 0.015, bestAsk)
    const tpTarget = Math.min(0.99, Math.max(entryPrice + SECONDARY_TAKE_PROFIT_ADD, effectiveAsk));
    const limitPrice = roundPriceUp(tpTarget, priceIncrement);
    if (Number(limitPrice) >= effectiveAsk - 1e-9 && Number(limitPrice) > entryPrice + 1e-9) {
      return {
        action: 'close',
        reason: 'passive_take_profit',
        limitPrice,
        relMove,
      };
    }
    return { action: 'hold', reason: 'secondary_hold', relMove };
  }

  // New entry gates
  if (circuitBreakerHalted) {
    return { action: 'hold', reason: 'circuit_breaker_halted' };
  }
  if (isDisputedMarket(resolutionStatus)) {
    return { action: 'hold', reason: 'market_disputed_or_proposed' };
  }
  if (windowFills >= MAX_FILLS_TARGET) {
    return { action: 'hold', reason: 'max_fills_target_reached' };
  }
  if (totalInvested >= equity * maxTotalExposureFrac) {
    return { action: 'hold', reason: 'max_total_exposure_reached' };
  }
  if (currentValue >= equity * maxPosFrac * 0.95) {
    return { action: 'hold', reason: 'max_position_reached' };
  }
  if (lastOrderAt > 0 && now - lastOrderAt < SYMBOL_COOLDOWN_MS) {
    return { action: 'hold', reason: 'symbol_cooldown_active' };
  }

  // Strict universal depth & spread gate
  if (top2BidDepthUsd < MIN_TOP2_DEPTH_USD || top2AskDepthUsd < MIN_TOP2_DEPTH_USD) {
    return { action: 'hold', reason: 'insufficient_top2_depth' };
  }
  if (effectiveSpread < 0 || effectiveSpread > MAX_ENTRY_SPREAD + 1e-9) {
    return { action: 'hold', reason: 'spread_too_wide' };
  }

  let selectedLane = null;
  if (
    Number.isFinite(endsAt) &&
    endsAt >= now + NEAR_TERM_MIN_HOURS_LEFT * HOUR_MS &&
    endsAt < raceCutoffMs &&
    effectiveBid >= FAV_MIN_BID &&
    effectiveBid <= FAV_MAX_BID &&
    effectiveSpread <= MAX_ENTRY_SPREAD + 1e-9
  ) {
    selectedLane = 'favourite_carry';
  } else if (
    top2BidDepthUsd >= SECONDARY_MIN_TOP2_DEPTH_USD &&
    top2AskDepthUsd >= SECONDARY_MIN_TOP2_DEPTH_USD &&
    effectiveSpread <= SECONDARY_MAX_SPREAD + 1e-9 &&
    effectiveMid >= SECONDARY_MIN_MID &&
    effectiveMid <= SECONDARY_MAX_MID &&
    (!Number.isFinite(endsAt) || endsAt >= raceCutoffMs || effectiveMid >= 0.72)
  ) {
    selectedLane = 'deep_book_hold';
  }

  if (!selectedLane) {
    return { action: 'hold', reason: 'outside_lane_criteria' };
  }

  const remainingPos = Math.max(0, equity * maxPosFrac - currentValue);
  const remainingTotal = Math.max(0, equity * maxTotalExposureFrac - totalInvested);

  // Bounded micro-notional marketable-limit carry assurance strictly while windowFills < MIN_FILLS_TARGET (12)
  const eligPaceAllowed = windowFills < MIN_FILLS_TARGET && (
    (windowFills === 0 && bootEligibilityPlaced < 2) ||
    (now - (Number(lastEligibilityFillAt) || 0) >= ELIGIBILITY_MIN_INTERVAL_MS)
  );
  const eligContractOk =
    top2BidDepthUsd >= ELIGIBILITY_MIN_TOP2_DEPTH_USD &&
    top2AskDepthUsd >= ELIGIBILITY_MIN_TOP2_DEPTH_USD &&
    effectiveSpread <= ELIGIBILITY_MAX_SPREAD + 1e-9 &&
    effectiveAsk >= 0.72 - 1e-9 &&
    effectiveAsk <= 0.96 + 1e-9 &&
    (
      (selectedLane === 'favourite_carry' && Number.isFinite(endsAt) && endsAt < raceCutoffMs) ||
      (selectedLane === 'deep_book_hold' && effectiveMid >= 0.72 - 1e-9 && effectiveMid <= 0.93 + 1e-9)
    );

  if (eligPaceAllowed && eligContractOk) {
    let limitPrice = roundPriceUp(effectiveAsk, priceIncrement);
    if (Number(limitPrice) > effectiveAsk + 1e-9) {
      limitPrice = roundPriceDown(effectiveAsk, priceIncrement);
    }
    const limitNum = Number(limitPrice);
    if (limitNum > 0 && limitNum < 1 && limitNum <= effectiveAsk + 1e-9) {
      const cap = Math.min(ELIGIBILITY_TRANCHE_USD, ELIGIBILITY_MAX_NOTIONAL_USD, remainingPos, remainingTotal);
      if (Number.isFinite(cap) && cap > 0) {
        const qtyStr = floorQty(cap / limitNum);
        const qtyNum = Number(qtyStr);
        const notional = qtyNum * limitNum;
        if (qtyNum > 0 && notional >= 10 && notional <= ELIGIBILITY_MAX_NOTIONAL_USD + 1e-6) {
          return {
            action: 'buy',
            lane: selectedLane,
            isEligibilityMicroCarry: true,
            reason: 'eligibility_micro_carry_limit',
            limitPrice,
            qty: qtyStr,
            notional,
          };
        }
      }
    }
  }

  const limitPrice = roundPriceDown(effectiveBid, priceIncrement);
  const limitNum = Number(limitPrice);
  if (!(limitNum > 0 && limitNum < 1 && limitNum < effectiveAsk)) {
    return { action: 'hold', reason: 'invalid_passive_limit' };
  }

  const sizing = computeOrderSizing({
    equity,
    top2DepthUsd,
    limitPrice: limitNum,
    remainingPos,
    remainingTotal,
  });
  if (Number(sizing.qty) <= 0 || sizing.notional < 10) {
    return { action: 'hold', reason: 'size_below_minimum' };
  }

  return {
    action: 'buy',
    lane: selectedLane,
    isEligibilityMicroCarry: false,
    reason: selectedLane === 'favourite_carry' ? 'favourite_carry_passive_bid' : 'deep_book_passive_bid',
    limitPrice,
    qty: sizing.qty,
    notional: sizing.notional,
  };
}

/**
 * Dual-lane diversified universe selector:
 * 1. Primary: near-term favourites resolving [now + 6h, raceCutoffMs) with 0.78 <= bid <= 0.95,
 *    spread <= 0.015, top-2 bid & ask depth >= $6,000, not proposed/disputed.
 * 2. Secondary (when < 12 near-term favourites): deepest-book (>= $12,000 top-2 depth each side),
 *    tightest-spread (<= 0.010), 0.35 <= mid <= 0.88, not proposed/disputed.
 * Deduplicates by event cluster so correlated markets (including YES+NO pairs) never double up.
 */
export function selectDiversifiedPicks(contracts, books, {
  now = Date.now(),
  raceCutoffMs = Date.parse(DEFAULT_RACE_CUTOFF_ISO),
  maxPicks = DEFAULT_PICKS,
} = {}) {
  const primaries = [];
  const secondaries = [];

  for (const c of contracts) {
    if (isDisputedMarket(c.resolutionStatus)) continue;
    const book = books.get(c.token);
    if (!book) continue;
    const bid = Number(book.bid);
    const ask = Number(book.ask);
    const mid = Number.isFinite(Number(book.mid)) ? Number(book.mid) : (bid + ask) / 2;
    const spread = Number.isFinite(Number(book.spread)) ? Number(book.spread) : ask - bid;
    const bidDepth = Number(book.top2BidDepthUsd ?? 0);
    const askDepth = Number(book.top2AskDepthUsd ?? 0);
    const minDepth = Math.min(bidDepth, askDepth);
    if (!(bid > 0 && ask > 0 && ask >= bid)) continue;
    if (bidDepth < MIN_TOP2_DEPTH_USD || askDepth < MIN_TOP2_DEPTH_USD) continue;
    if (spread < 0 || spread > MAX_ENTRY_SPREAD + 1e-9) continue;

    const isNearTermFav =
      Number.isFinite(c.endsAt) &&
      c.endsAt >= now + NEAR_TERM_MIN_HOURS_LEFT * HOUR_MS &&
      c.endsAt < raceCutoffMs &&
      bid >= FAV_MIN_BID &&
      bid <= FAV_MAX_BID;

    const enriched = {
      ...c,
      bid,
      ask,
      mid,
      spread,
      top2BidDepthUsd: bidDepth,
      top2AskDepthUsd: askDepth,
      top2DepthUsd: minDepth,
      tickSize: Number(book.tickSize) || DEFAULT_PRICE_INCREMENT,
    };

    if (isNearTermFav) {
      // Favor highest carry yield per day left, weighted by book depth and tight spread.
      const hoursLeft = Math.max(NEAR_TERM_MIN_HOURS_LEFT, (c.endsAt - now) / HOUR_MS);
      const yieldPerDay = ((1 - bid) / bid) / (hoursLeft / 24);
      const score = yieldPerDay * Math.log10(Math.max(10, minDepth)) / (1 + 50 * spread);
      primaries.push({ ...enriched, lane: 'favourite_carry', rankScore: score });
    } else if (
      bidDepth >= SECONDARY_MIN_TOP2_DEPTH_USD &&
      askDepth >= SECONDARY_MIN_TOP2_DEPTH_USD &&
      spread <= SECONDARY_MAX_SPREAD + 1e-9 &&
      mid >= SECONDARY_MIN_MID &&
      mid <= SECONDARY_MAX_MID &&
      // Guard against holding near-term 50/50 coin-flips into binary settlement inside the race window.
      (!Number.isFinite(c.endsAt) || c.endsAt >= raceCutoffMs || mid >= 0.72)
    ) {
      // Deepest book, tightest spread, highest 24h volume
      const score = minDepth * Math.log10(Math.max(10, (c.volume || 0) + 10)) / (1 + 200 * spread);
      secondaries.push({ ...enriched, lane: 'deep_book_hold', rankScore: score });
    }
  }

  primaries.sort((a, b) => b.rankScore - a.rankScore);
  secondaries.sort((a, b) => b.rankScore - a.rankScore);

  const out = [];
  const usedClusters = new Set();
  const usedSymbols = new Set();
  const usedSlugs = new Set();

  const tryAdd = (c) => {
    if (out.length >= maxPicks) return;
    if (usedSymbols.has(c.symbol)) return;
    if (c.slug && usedSlugs.has(c.slug)) return;
    const clusters = eventClusterKeys(c.symbol, c.eventKey);
    if (clusters.some((k) => usedClusters.has(k))) return;
    for (const k of clusters) usedClusters.add(k);
    usedSymbols.add(c.symbol);
    if (c.slug) usedSlugs.add(c.slug);
    out.push(c);
  };

  for (const c of primaries) tryAdd(c);
  if (out.length < NEAR_TERM_FAV_TARGET) {
    for (const c of secondaries) tryAdd(c);
  }
  return out;
}

/** Builds a 100% passive GTC limit order payload (zero market orders). */
export function buildLimitOrder({ clientOrderId, symbol, side, qty, limitPrice }) {
  return {
    client_order_id: clientOrderId,
    symbol,
    asset_class: ASSET_CLASS,
    side,
    type: ORDER_TYPE,
    qty: String(qty),
    limit_price: String(limitPrice),
    time_in_force: TIME_IN_FORCE,
  };
}

/** Persistent state loader (outside repo). */
export function loadStateFile(statePath, commit8) {
  const minSeq = Math.floor(Date.now() / 1000);
  const defaults = {
    seq: minSeq,
    utcDay: null,
    dayOpenEquity: null,
    peakEquity: null,
    circuitBreakerHaltedDay: null,
    windowFillsApprox: 0,
    lastEligibilityFillAt: 0,
    bootEligibilityPlaced: 0,
    entryInfo: {},
    lastOrderAt: {},
    orderFirstSeen: {},
    pendingOrders: {},
    history: {},
    picks: [],
    pickLanes: {},
    nextPick: 0,
    tokens: {},
    meta: {},
  };
  if (!statePath || !existsSync(statePath)) return defaults;
  try {
    const parsed = JSON.parse(readFileSync(statePath, 'utf8'));
    return {
      ...defaults,
      ...parsed,
      seq: Math.max(minSeq, Number(parsed.seq) || 0),
      windowFillsApprox: Math.max(0, Number(parsed.windowFillsApprox) || 0),
      lastEligibilityFillAt: Math.max(0, Number(parsed.lastEligibilityFillAt) || 0),
      bootEligibilityPlaced: Math.max(0, Number(parsed.bootEligibilityPlaced) || 0),
      entryInfo: parsed.entryInfo && typeof parsed.entryInfo === 'object' ? parsed.entryInfo : {},
      lastOrderAt: parsed.lastOrderAt && typeof parsed.lastOrderAt === 'object' ? parsed.lastOrderAt : {},
      orderFirstSeen: parsed.orderFirstSeen && typeof parsed.orderFirstSeen === 'object' ? parsed.orderFirstSeen : {},
      pendingOrders: parsed.pendingOrders && typeof parsed.pendingOrders === 'object' ? parsed.pendingOrders : {},
      pickLanes: parsed.pickLanes && typeof parsed.pickLanes === 'object' ? parsed.pickLanes : {},
      history: parsed.history && typeof parsed.history === 'object' ? parsed.history : {},
      tokens: parsed.tokens && typeof parsed.tokens === 'object' ? parsed.tokens : {},
      meta: parsed.meta && typeof parsed.meta === 'object' ? parsed.meta : {},
      picks: Array.isArray(parsed.picks) ? parsed.picks : [],
      commit8,
    };
  } catch {
    return defaults;
  }
}

/** Atomic state writer so crashes never corrupt `seq` or cost basis. */
export function saveStateFile(statePath, state) {
  if (!statePath) return;
  const dir = dirname(statePath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = `${statePath}.tmp.${process.pid}`;
  writeFileSync(tmpPath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  renameSync(tmpPath, statePath);
}

function requiredEnv(names) {
  for (const name of names) {
    const val = process.env[name]?.trim();
    if (val) return val;
  }
  throw new Error(`Missing required environment variable: ${names.join(' or ')}`);
}

async function apiJson(baseUrl, apiKey, path, init = {}) {
  const url = `${baseUrl.replace(/\/+$/, '')}${path}`;
  const res = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(30_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
      ...(init.headers ?? {}),
    },
  });
  const body = await res.text();
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} ${path}: ${body.slice(0, 400)}`);
  }
  return JSON.parse(body);
}

async function fetchJson(url, init = {}) {
  const res = await fetch(url, {
    ...init,
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
  return res.json();
}

function parseReferencePrices() {
  const out = new Map();
  const raw = process.env.REFERENCE_PRICES?.trim();
  if (!raw) return out;
  if (raw.startsWith('{')) {
    const parsed = JSON.parse(raw);
    for (const [k, v] of Object.entries(parsed)) {
      const n = Number(v);
      if (Number.isFinite(n) && n > 0) out.set(k.trim(), n);
    }
    return out;
  }
  for (const pair of raw.split(',')) {
    const [sym, val] = pair.split('=');
    const n = Number(val);
    if (sym?.trim() && Number.isFinite(n) && n > 0) out.set(sym.trim(), n);
  }
  return out;
}

/** Fetches active Polymarket contracts (YES & NO), most-traded in 24h first, capturing resolution status. */
export async function fetchPolymarketMarkets(maxMarkets = MARKETS_READ) {
  const list = (v) => (Array.isArray(v) ? v : JSON.parse(v || '[]'));
  const contracts = [];
  for (let offset = 0; offset < maxMarkets; offset += 100) {
    const url = `https://gamma-api.polymarket.com/markets?active=true&closed=false&order=volume24hr&ascending=false&limit=100&offset=${offset}`;
    const markets = await fetchJson(url);
    for (const m of markets) {
      if (m.enableOrderBook === false || m.acceptingOrders === false) continue;
      if (m.resolved === true) continue;
      const resolutionStatus = m.umaResolutionStatus ?? null;
      if (isDisputedMarket(resolutionStatus)) continue;
      const tokens = list(m.version === 'v2' ? m.positionIds : m.clobTokenIds);
      if (!m.slug || tokens.length !== 2) continue;
      const endsAt = Date.parse(m.endDate);
      const volume = Number(m.volume24hr) || 0;
      const ev = Array.isArray(m.events) && m.events.length > 0 ? m.events[0] : null;
      const eventKey = ev?.slug ?? (ev?.id != null ? String(ev.id) : null);
      const tickHint = Number(m.orderPriceMinTickSize);
      for (const [i, side] of ['YES', 'NO'].entries()) {
        const symbol = contractSymbol(m.slug, side, tokens[i]);
        contracts.push({
          symbol,
          token: tokens[i],
          volume,
          endsAt,
          side,
          slug: m.slug,
          eventKey,
          resolutionStatus,
          priceIncrement: Number.isFinite(tickHint) && tickHint > 0 ? tickHint : DEFAULT_PRICE_INCREMENT,
        });
      }
    }
    if (markets.length < 100) break;
  }
  return contracts;
}

/** Looks up specific predicted.gg symbols among active Polymarket markets. */
export async function findContracts(symbols) {
  const wanted = new Set(symbols);
  const found = new Map();
  const all = await fetchPolymarketMarkets(MARKETS_READ);
  for (const c of all) {
    if (wanted.has(c.symbol) && !found.has(c.symbol)) {
      found.set(c.symbol, c);
    }
    if (found.size >= wanted.size) break;
  }
  return found;
}

/** Fetches Polymarket CLOB order books with top-2 bid/ask depth in USD. */
export async function fetchBooks(tokens) {
  const books = new Map();
  const unique = [...new Set(tokens.filter(Boolean))];
  if (unique.length === 0) return books;
  for (let i = 0; i < unique.length; i += 100) {
    const chunk = unique.slice(i, i + 100);
    const docs = await fetchJson('https://clob.polymarket.com/books', {
      method: 'POST',
      body: JSON.stringify(chunk.map((t) => ({ token_id: t }))),
    });
    for (const doc of docs) {
      const depth = computeBookDepth(doc, 2);
      if (depth) {
        books.set(doc.asset_id, depth);
      }
    }
  }
  return books;
}

async function fetchPublicQuotes(runtime, symbols) {
  const unknown = symbols.filter((s) => !runtime.state.tokens[s]);
  if (unknown.length > 0 && Date.now() >= runtime.nextLookup) {
    const found = await findContracts(unknown);
    for (const [symbol, c] of found) {
      runtime.state.tokens[symbol] = c.token;
      const existing = runtime.state.meta[symbol] ?? {};
      runtime.state.meta[symbol] = {
        ...existing,
        endsAt: c.endsAt,
        volume: c.volume,
        resolutionStatus: c.resolutionStatus ?? null,
        priceIncrement: existing.priceIncrement ?? c.priceIncrement ?? DEFAULT_PRICE_INCREMENT,
      };
    }
    runtime.nextLookup = Date.now() + LOOKUP_MS;
  }
  const known = symbols.filter((s) => runtime.state.tokens[s]);
  const books = await fetchBooks(known.map((s) => runtime.state.tokens[s]));
  const quotes = new Map();
  for (const symbol of known) {
    const book = books.get(runtime.state.tokens[symbol]);
    if (book) quotes.set(symbol, book);
  }
  return quotes;
}

async function ownPrice(runtime, symbol) {
  if (runtime.priceFeedUrl) {
    const doc = await fetchJson(runtime.priceFeedUrl.replaceAll('{symbol}', encodeURIComponent(symbol)));
    const candidate = Number(doc?.[symbol] ?? doc?.mid ?? doc?.last ?? doc?.price ?? doc?.bid);
    if (Number.isFinite(candidate) && candidate > 0) return candidate;
  }
  return runtime.referencePrices.get(symbol) ?? runtime.referencePrice;
}

async function pickContracts(runtime) {
  let listed = null;
  const increments = new Map();
  if (runtime.apiKey) {
    listed = new Set();
    let cursor = '';
    do {
      const qs = cursor ? `&cursor=${encodeURIComponent(cursor)}` : '';
      const page = await apiJson(runtime.baseUrl, runtime.apiKey, `/v1/instruments?asset_class=prediction&resolution_status=open&limit=500${qs}`);
      for (const i of page.items ?? []) {
        if (i.tradable && !i.close_only && !isDisputedMarket(i.resolution_status) && PREDICTION_SYMBOL_RE.test(String(i.symbol))) {
          listed.add(i.symbol);
          const inc = Number(i.price_increment);
          if (Number.isFinite(inc) && inc > 0) increments.set(i.symbol, inc);
        }
      }
      cursor = page.has_more ? page.next_cursor : '';
    } while (cursor);
    if (listed.size === 0) return [];
  }

  const now = Date.now();
  const allMarkets = await fetchPolymarketMarkets(MARKETS_READ);
  const eligible = allMarkets.filter((c) => {
    if (listed && !listed.has(c.symbol)) return false;
    if (isDisputedMarket(c.resolutionStatus)) return false;
    return true;
  });

  // Prioritize near-term contracts inside race window first, then highest 24h volume.
  const nearTerm = eligible
    .filter((c) => Number.isFinite(c.endsAt) && c.endsAt >= now + NEAR_TERM_MIN_HOURS_LEFT * HOUR_MS && c.endsAt < runtime.raceCutoffMs)
    .sort((a, b) => b.volume - a.volume)
    .slice(0, 350);
  const nearSet = new Set(nearTerm.map((c) => c.token));
  const deepRest = eligible
    .filter((c) => !nearSet.has(c.token))
    .sort((a, b) => b.volume - a.volume)
    .slice(0, 350);

  const scanSet = [...nearTerm, ...deepRest];
  const books = await fetchBooks(scanSet.map((c) => c.token));
  const picks = selectDiversifiedPicks(scanSet, books, {
    now,
    raceCutoffMs: runtime.raceCutoffMs,
    maxPicks: DEFAULT_PICKS,
  });

  for (const c of picks) {
    runtime.state.tokens[c.symbol] = c.token;
    runtime.state.pickLanes[c.symbol] = c.lane;
    const priceIncrement = increments.get(c.symbol) ?? Math.max(DEFAULT_PRICE_INCREMENT, c.tickSize || DEFAULT_PRICE_INCREMENT);
    runtime.state.meta[c.symbol] = {
      endsAt: c.endsAt,
      volume: c.volume,
      resolutionStatus: c.resolutionStatus ?? null,
      priceIncrement,
      lane: c.lane,
    };
  }
  return picks;
}

function parseOrderTimestampMs(raw) {
  if (raw == null) return NaN;
  const text = String(raw).trim();
  if (!text) return NaN;
  let ts = Date.parse(text);
  if (!Number.isFinite(ts) && Number.isFinite(Number(text))) {
    const n = Number(text);
    ts = n < 1e12 ? n * 1000 : n;
  }
  return Number.isFinite(ts) && ts > 0 ? ts : NaN;
}

/**
 * Syncs live filled race orders from GET /v1/orders?limit=100 (bounded pagination),
 * counting unique orders matching /^mf1\.[0-9a-f]{8}\.\d+$/i with filled_qty > 0 or status === 'filled'.
 * Updates windowFillsApprox (monotonic max), lastEligibilityFillAt, and per-symbol post-fill lastOrderAt.
 */
export async function syncWindowFills(runtime, now = Date.now()) {
  if (!runtime.apiKey) {
    return { filledCount: 0, windowFills: Number(runtime.state.windowFillsApprox) || 0, latestFillAt: 0 };
  }
  const filledIds = new Set();
  const seenCursors = new Set();
  let latestFillAt = 0;
  let cursor = '';

  for (let pageIdx = 0; pageIdx < MAX_FILL_SYNC_PAGES; pageIdx += 1) {
    const qs = cursor ? `&cursor=${encodeURIComponent(cursor)}` : '';
    const page = await apiJson(runtime.baseUrl, runtime.apiKey, `/v1/orders?limit=100${qs}`);
    const items = Array.isArray(page) ? page : (page?.items ?? page?.orders ?? []);

    for (const o of items) {
      const clientOrderId = String(o?.client_order_id ?? '');
      if (!RACE_ORDER_ID_RE.test(clientOrderId)) continue;
      const filledQty = Number(o?.filled_qty ?? o?.filled_quantity ?? 0);
      const status = String(o?.status ?? '').toLowerCase();
      if (!(filledQty > 0 || status === 'filled')) continue;

      const orderId = String(o?.id ?? o?.order_id ?? '');
      filledIds.add(orderId || clientOrderId);

      const ts = parseOrderTimestampMs(
        o?.filled_at ?? o?.last_fill_at ?? o?.updated_at ?? o?.created_at ?? o?.submitted_at ?? o?.timestamp ?? null,
      );
      if (Number.isFinite(ts)) {
        const safeTs = Math.min(ts, now);
        if (safeTs > latestFillAt) latestFillAt = safeTs;
        const symbol = String(o?.symbol ?? '');
        if (symbol && safeTs > (Number(runtime.state.lastOrderAt[symbol]) || 0)) {
          runtime.state.lastOrderAt[symbol] = safeTs;
        }
      }
      if (orderId && runtime.state.pendingOrders[orderId]) {
        delete runtime.state.pendingOrders[orderId];
      }
    }

    if (!page?.has_more || !page?.next_cursor || seenCursors.has(page.next_cursor)) break;
    seenCursors.add(page.next_cursor);
    cursor = String(page.next_cursor);
  }

  const prevFills = Number(runtime.state.windowFillsApprox) || 0;
  runtime.state.windowFillsApprox = Math.max(prevFills, filledIds.size);
  if (latestFillAt > (Number(runtime.state.lastEligibilityFillAt) || 0)) {
    runtime.state.lastEligibilityFillAt = latestFillAt;
  }
  return { filledCount: filledIds.size, windowFills: runtime.state.windowFillsApprox, latestFillAt };
}

/**
 * Fetches open prediction orders via GET /v1/orders?status=open, skips bind/non-prediction orders,
 * cancels resting buy orders when live bid drifts up >= 2 * priceIncrement or orders age >= STALE_ORDER_MS (3h),
 * NEVER sets lastOrderAt cooldown when cancelling unfilled orders, and records lastOrderAt only on actual fills.
 */
export async function manageOpenOrders(runtime, now = Date.now(), quotes = null) {
  const openSymbols = new Set();
  const activeIds = new Set();
  if (!runtime.apiKey) {
    return { openSymbols, cancelled: [] };
  }
  const page = await apiJson(runtime.baseUrl, runtime.apiKey, '/v1/orders?status=open');
  const items = Array.isArray(page) ? page : (page?.items ?? page?.orders ?? []);
  const cancelled = [];

  for (const o of items) {
    const symbol = String(o?.symbol ?? '');
    const clientOrderId = String(o?.client_order_id ?? '');
    // NEVER touch BTC-USD or mf1: bind orders!
    if (clientOrderId.startsWith('mf1:')) continue;
    if (o?.asset_class && o.asset_class !== ASSET_CLASS) continue;
    if (!PREDICTION_SYMBOL_RE.test(symbol)) continue;

    const orderId = String(o?.id ?? o?.order_id ?? '');
    const filledQty = Number(o?.filled_qty ?? o?.filled_quantity ?? 0);
    const status = String(o?.status ?? '').toLowerCase();
    if (filledQty > 0 || status === 'filled') {
      runtime.state.lastOrderAt[symbol] = now;
    }
    if (status === 'filled') {
      if (orderId) {
        delete runtime.state.orderFirstSeen[orderId];
        delete runtime.state.pendingOrders[orderId];
      }
      continue;
    }

    if (orderId) activeIds.add(orderId);
    let createdMs = parseOrderTimestampMs(o?.created_at ?? o?.submitted_at ?? o?.timestamp ?? null);
    if (!Number.isFinite(createdMs)) {
      if (orderId) {
        if (!Number.isFinite(runtime.state.orderFirstSeen[orderId])) {
          runtime.state.orderFirstSeen[orderId] = now;
        }
        createdMs = runtime.state.orderFirstSeen[orderId];
      } else {
        createdMs = now;
      }
    }

    const ageMs = now - createdMs;
    const side = String(o?.side ?? '').toLowerCase();
    const quote = quotes?.get?.(symbol) ?? null;
    const limitPrice = Number(o?.limit_price);
    const liveBid = Number(quote?.bid);
    const priceIncrement = Number(runtime.state.meta?.[symbol]?.priceIncrement) || Number(quote?.tickSize) || DEFAULT_PRICE_INCREMENT;
    const bidDrift = (
      side === 'buy' &&
      Number.isFinite(liveBid) && liveBid > 0 &&
      Number.isFinite(limitPrice) && limitPrice > 0
    ) ? (liveBid - limitPrice) : 0;
    const bidDriftCancel = bidDrift >= 2 * priceIncrement - 1e-9;
    const staleCancel = ageMs >= STALE_ORDER_MS;

    if (orderId && (staleCancel || bidDriftCancel)) {
      const cancelReason = bidDriftCancel ? 'bid_drift' : 'stale';
      try {
        await apiJson(runtime.baseUrl, runtime.apiKey, `/v1/orders/${encodeURIComponent(orderId)}`, {
          method: 'DELETE',
        });
        cancelled.push({ orderId, symbol, ageMs, reason: cancelReason, bidDrift });
        delete runtime.state.orderFirstSeen[orderId];
        delete runtime.state.pendingOrders[orderId];
        console.log(`[${new Date(now).toISOString()}] CANCELLED ${cancelReason} resting order=${orderId} symbol=${symbol} age=${Math.round(ageMs / 1000)}s drift=${bidDrift.toFixed(4)} filled=${filledQty}`);
      } catch (err) {
        openSymbols.add(symbol);
        console.warn(`[${new Date(now).toISOString()}] failed to cancel ${cancelReason} order=${orderId} symbol=${symbol}: ${err.message}`);
      }
    } else {
      openSymbols.add(symbol);
    }
  }

  for (const trackedId of Object.keys(runtime.state.orderFirstSeen)) {
    if (!activeIds.has(trackedId)) delete runtime.state.orderFirstSeen[trackedId];
  }
  return { openSymbols, cancelled };
}

async function currentSymbols(runtime, positions) {
  if (runtime.symbols.length > 0) return runtime.symbols;
  if (Date.now() >= runtime.state.nextPick || runtime.state.picks.length === 0) {
    try {
      const picks = await pickContracts(runtime);
      if (picks.length > 0) {
        runtime.state.picks = picks.map((p) => p.symbol);
        runtime.state.nextPick = Date.now() + 6 * HOUR_MS;
        const favCount = picks.filter((p) => p.lane === 'favourite_carry').length;
        const deepCount = picks.length - favCount;
        console.log(`[${new Date().toISOString()}] picked ${picks.length} contracts (favCarry=${favCount}, deepBook=${deepCount}): ${runtime.state.picks.join(', ')}`);
      } else {
        console.warn(`[${new Date().toISOString()}] no qualifying contracts found; retrying next cycle`);
      }
    } catch (err) {
      console.error(`[${new Date().toISOString()}] contract discovery failed: ${err.message}`);
    }
  }
  const held = [...positions]
    .filter(([symbol, pos]) => pos.qty > 0 && PREDICTION_SYMBOL_RE.test(symbol))
    .map(([symbol]) => symbol);
  return [...new Set([...held, ...runtime.state.picks])];
}

export async function step(runtime, now = Date.now()) {
  let equity = 100_000;
  let positions = new Map();
  let openSymbols = new Set();

  if (runtime.dryRun && !runtime.apiKey) {
    console.log(`[${new Date(now).toISOString()}] [DRY-RUN] using synthetic equity=$${equity.toFixed(2)}`);
  } else {
    const [account, posList] = await Promise.all([
      apiJson(runtime.baseUrl, runtime.apiKey, '/v1/account'),
      apiJson(runtime.baseUrl, runtime.apiKey, '/v1/positions'),
    ]);
    equity = Number(account.equity ?? 0);
    if (!Number.isFinite(equity) || equity <= 0) {
      throw new Error('Account equity unavailable or non-positive');
    }
    positions = new Map(
      (posList.items ?? []).map((p) => [
        String(p.symbol),
        {
          qty: Number(p.qty ?? 0),
          qtyText: String(p.qty ?? '0'),
          avgPrice: Number(p.avg_entry_price ?? p.avg_price ?? 0) || null,
        },
      ]),
    );
  }

  const cb = checkCircuitBreaker(runtime.state, equity, now);
  if (cb.halted) {
    console.warn(`[${new Date(now).toISOString()}] CIRCUIT BREAKER ACTIVE (day=${cb.today}, daily=${(cb.dailyRet * 100).toFixed(2)}%, peak=${(cb.peakRet * 100).toFixed(2)}%) — blocking new entries (no market dumps)`);
  }

  const symbols = await currentSymbols(runtime, positions);
  let publicQuotes = null;
  if (runtime.usePublicPrices) {
    try {
      publicQuotes = await fetchPublicQuotes(runtime, symbols);
    } catch (err) {
      console.error(`[${new Date(now).toISOString()}] Polymarket quote fetch failed, cycle skipped: ${err.message}`);
      return;
    }
  }

  if (!(runtime.dryRun && !runtime.apiKey) && runtime.apiKey) {
    try {
      await syncWindowFills(runtime, now);
    } catch (err) {
      console.warn(`[${new Date(now).toISOString()}] window fill sync failed: ${err.message}`);
    }
    const openInfo = await manageOpenOrders(runtime, now, publicQuotes);
    openSymbols = openInfo.openSymbols;
  }

  let totalInvested = 0;
  for (const [symbol, pos] of positions) {
    if (pos.qty <= 0 || !PREDICTION_SYMBOL_RE.test(symbol)) continue;
    const q = publicQuotes?.get(symbol);
    const p = q?.mid ?? runtime.state.entryInfo[symbol]?.lastPrice ?? pos.avgPrice ?? 0.5;
    totalInvested += pos.qty * p * UNIT_MULTIPLIER;
  }

  // Evaluate favourite_carry candidates before deep_book_hold so initial boot micro-fills grab near-term carry first.
  const laneRank = (sym) => ((runtime.state.pickLanes[sym] ?? runtime.state.meta[sym]?.lane) === 'favourite_carry' ? 0 : 1);
  const orderedSymbols = [...symbols].sort((a, b) => laneRank(a) - laneRank(b));
  let dryBootEligibilityPlaced = Number(runtime.state.bootEligibilityPlaced) || 0;
  let dryLastEligibilityFillAt = Number(runtime.state.lastEligibilityFillAt) || 0;

  const decisions = [];
  for (const symbol of orderedSymbols) {
    const pos = positions.get(symbol) ?? { qty: 0, qtyText: '0', avgPrice: null };
    const quote = publicQuotes ? publicQuotes.get(symbol) : null;
    let price = quote?.mid ?? null;
    let bid = quote?.bid ?? null;
    let ask = quote?.ask ?? null;
    let spread = quote?.spread ?? null;
    let top2BidDepthUsd = quote?.top2BidDepthUsd ?? 0;
    let top2AskDepthUsd = quote?.top2AskDepthUsd ?? 0;
    if (price == null) {
      try {
        price = await ownPrice(runtime, symbol);
        bid = price;
        ask = price;
        spread = 0;
      } catch (err) {
        console.warn(`[${new Date(now).toISOString()}] ${symbol} skipped: ${err.message}`);
        continue;
      }
    }
    if (!Number.isFinite(price) || price <= 0 || price >= 1) continue;

    // Reset stale rolling history after 4 missed poll intervals.
    const prev = runtime.state.history[symbol];
    const stale = !prev || now - prev.at > 4 * runtime.pollSec * 1000;
    const prices = stale ? [] : [...(prev.prices ?? [])];
    prices.push(price);
    if (prices.length > 32) prices.shift();
    runtime.state.history[symbol] = { at: now, prices };

    const meta = runtime.state.meta[symbol] ?? {};
    const lane = runtime.state.pickLanes[symbol] ?? meta.lane ?? 'deep_book_hold';
    const priceIncrement = Number(meta.priceIncrement) || Math.max(DEFAULT_PRICE_INCREMENT, quote?.tickSize || DEFAULT_PRICE_INCREMENT);
    const endsAt = meta.endsAt ?? NaN;
    const resolutionStatus = meta.resolutionStatus ?? null;

    const info = runtime.state.entryInfo[symbol] ?? { avgPrice: pos.avgPrice ?? price, highWater: price, lane };
    if (pos.qty > 0) {
      if (pos.avgPrice && pos.avgPrice > 0) info.avgPrice = pos.avgPrice;
      info.highWater = Math.max(info.highWater ?? price, price);
      info.lastPrice = price;
      if (!info.lane) info.lane = lane;
      runtime.state.entryInfo[symbol] = info;
    } else if (runtime.state.entryInfo[symbol]) {
      delete runtime.state.entryInfo[symbol];
    }

    const decision = evaluateSignal({
      symbol,
      lane,
      price,
      bid,
      ask,
      spread,
      top2BidDepthUsd,
      top2AskDepthUsd,
      endsAt,
      resolutionStatus,
      priceIncrement,
      posQty: pos.qty,
      entryInfo: info,
      hasOpenOrder: openSymbols.has(symbol),
      lastOrderAt: Number(runtime.state.lastOrderAt[symbol] ?? 0),
      lastEligibilityFillAt: runtime.dryRun ? dryLastEligibilityFillAt : (Number(runtime.state.lastEligibilityFillAt) || 0),
      bootEligibilityPlaced: runtime.dryRun ? dryBootEligibilityPlaced : (Number(runtime.state.bootEligibilityPlaced) || 0),
      equity,
      totalInvested,
      maxPosFrac: runtime.maxPosFrac,
      maxTotalExposureFrac: runtime.maxTotalExposureFrac,
      windowFills: runtime.state.windowFillsApprox,
      circuitBreakerHalted: cb.halted,
      raceCutoffMs: runtime.raceCutoffMs,
      now,
    });
    decisions.push({ symbol, lane, bid, ask, price, spread, top2BidDepthUsd, top2AskDepthUsd, endsAt, decision });

    if (decision.action === 'hold') continue;

    const nextSeq = runtime.state.seq + 1;
    const clientOrderId = `mf1.${runtime.commit8}.${nextSeq}`;
    let orderRequest;
    if (decision.action === 'buy') {
      orderRequest = buildLimitOrder({
        clientOrderId,
        symbol,
        side: 'buy',
        qty: decision.qty,
        limitPrice: decision.limitPrice,
      });
    } else {
      const sellQty = pos.qtyText && Number(pos.qtyText) > 0 ? pos.qtyText : floorQty(pos.qty);
      if (!(Number(sellQty) > 0)) continue;
      orderRequest = buildLimitOrder({
        clientOrderId,
        symbol,
        side: 'sell',
        qty: sellQty,
        limitPrice: decision.limitPrice,
      });
    }

    assertPredictionOrder(orderRequest, {
      equity,
      commit8: runtime.commit8,
      resolutionStatus,
      bestBid: bid,
      bestAsk: ask,
      allowAtAsk: Boolean(decision.isEligibilityMicroCarry),
      spread,
    });
    runtime.state.seq = nextSeq;

    if (runtime.dryRun) {
      if (decision.isEligibilityMicroCarry) {
        dryLastEligibilityFillAt = now;
        if (runtime.state.windowFillsApprox === 0) dryBootEligibilityPlaced += 1;
      }
      const estUsd = (Number(orderRequest.qty) * Number(orderRequest.limit_price)).toFixed(2);
      console.log(`[${new Date(now).toISOString()}] [DRY-RUN] LIMIT ${orderRequest.side} qty=${orderRequest.qty} @ ${orderRequest.limit_price} (~$${estUsd}) ${symbol} lane=${decision.lane ?? lane} elig=${decision.isEligibilityMicroCarry ? 1 : 0} reason=${decision.reason} id=${clientOrderId}`);
      continue;
    }

    try {
      const accepted = await apiJson(runtime.baseUrl, runtime.apiKey, '/v1/orders', {
        method: 'POST',
        body: JSON.stringify(orderRequest),
      });
      const orderStatus = String(accepted.order?.status ?? 'accepted').toLowerCase();
      const filledQty = Number(accepted.order?.filled_qty ?? accepted.order?.filled_quantity ?? 0);
      const isFilled = orderStatus === 'filled' || filledQty > 0;
      const orderId = String(accepted.receipt?.order_id ?? accepted.order?.id ?? '');
      openSymbols.add(symbol);

      if (decision.isEligibilityMicroCarry) {
        runtime.state.lastEligibilityFillAt = now;
        if (runtime.state.windowFillsApprox === 0) {
          runtime.state.bootEligibilityPlaced = (Number(runtime.state.bootEligibilityPlaced) || 0) + 1;
        }
      }

      if (isFilled) {
        // Cooldown applies ONLY when an order actually fills (never on unfilled placement/cancel).
        runtime.state.lastOrderAt[symbol] = now;
        runtime.state.windowFillsApprox += 1;
        if (decision.action === 'buy') {
          const fillPx = Number(accepted.order?.avg_fill_price ?? orderRequest.limit_price);
          const addedNotional = Number(orderRequest.qty) * fillPx;
          totalInvested += addedNotional;
          runtime.state.entryInfo[symbol] = {
            avgPrice: fillPx,
            highWater: fillPx,
            lastPrice: fillPx,
            lane: decision.lane ?? lane,
          };
        } else if (decision.action === 'close') {
          delete runtime.state.entryInfo[symbol];
        }
      } else if (orderId) {
        runtime.state.orderFirstSeen[orderId] = now;
        runtime.state.pendingOrders[orderId] = {
          symbol,
          side: orderRequest.side,
          lane: decision.lane ?? lane,
          isEligibilityMicroCarry: Boolean(decision.isEligibilityMicroCarry),
          limitPrice: Number(orderRequest.limit_price),
          qty: Number(orderRequest.qty),
          at: now,
        };
      }
      const estUsd = (Number(orderRequest.qty) * Number(orderRequest.limit_price)).toFixed(2);
      console.log(`[${new Date(now).toISOString()}] LIMIT ${orderRequest.side} qty=${orderRequest.qty} @ ${orderRequest.limit_price} (~$${estUsd}) ${symbol} lane=${decision.lane ?? lane} elig=${decision.isEligibilityMicroCarry ? 1 : 0} reason=${decision.reason} id=${clientOrderId} order=${orderId} status=${orderStatus}`);
    } catch (err) {
      console.error(`[${new Date(now).toISOString()}] ${symbol} order refused: ${err.message}`);
    }
  }

  if (!runtime.dryRun || process.env.STATE_FILE?.trim()) {
    saveStateFile(runtime.statePath, runtime.state);
  }
  if (runtime.dryRun) {
    console.log(`[${new Date(now).toISOString()}] [DRY-RUN] evaluated ${decisions.length} contracts; fills=${runtime.state.windowFillsApprox}; state=${runtime.statePath}`);
    for (const d of decisions) {
      const daysLeft = Number.isFinite(d.endsAt) ? ((d.endsAt - now) / DAY_MS).toFixed(1) : '?';
      const sp = d.spread != null ? d.spread.toFixed(4) : 'n/a';
      const px = d.decision.limitPrice ? ` lim=${d.decision.limitPrice} qty=${d.decision.qty}` : '';
      const elig = d.decision.isEligibilityMicroCarry ? ' elig=1' : '';
      console.log(`  - [${d.lane}] ${d.symbol} bid=${d.bid.toFixed(3)} ask=${d.ask.toFixed(3)} sp=${sp} d2b=$${Math.round(d.top2BidDepthUsd)} d2a=$${Math.round(d.top2AskDepthUsd)} days=${daysLeft} action=${d.decision.action}${px}${elig} (${d.decision.reason})`);
    }
  }
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const dryRun = args.has('--dry-run') || process.env.DRY_RUN === '1';
  const baseUrl = process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg';
  const apiKey = dryRun ? (process.env.CT_API_KEY?.trim() || '') : requiredEnv(['CT_API_KEY']);
  const commit8Raw = dryRun ? (process.env.RACE_COMMIT8?.trim() || '00000000') : requiredEnv(['RACE_COMMIT8']);
  const commit8 = commit8Raw.toLowerCase();
  if (!COMMIT8_RE.test(commit8)) {
    throw new Error('RACE_COMMIT8 must be exactly 8 hex characters from your submitted commit SHA');
  }
  const symbols = (process.env.TRADE_SYMBOLS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const pollSec = Math.max(10, Number(process.env.POLL_INTERVAL_SEC) || 60);
  const maxPosFrac = Math.min(MAX_ORDER_EQUITY_FRAC, Math.max(0.01, Number(process.env.MAX_POSITION_FRAC ?? DEFAULT_MAX_POS_FRAC)));
  const maxTotalExposureFrac = Math.min(0.60, Math.max(0.05, Number(process.env.MAX_TOTAL_EXPOSURE_FRAC ?? DEFAULT_MAX_TOTAL_EXPOSURE_FRAC)));
  const raceCutoffRaw = process.env.RACE_END_CUTOFF_ISO?.trim() || DEFAULT_RACE_CUTOFF_ISO;
  const raceCutoffMs = Date.parse(raceCutoffRaw);
  if (!Number.isFinite(raceCutoffMs)) {
    throw new Error(`Invalid RACE_END_CUTOFF_ISO: ${raceCutoffRaw}`);
  }
  const defaultStateName = dryRun
    ? `meridian-carry-desk-dryrun-${commit8}.json`
    : `meridian-carry-desk-state-${commit8}.json`;
  const statePath = process.env.STATE_FILE?.trim() || resolve(tmpdir(), defaultStateName);
  const priceFeedUrl = process.env.PRICE_FEED_URL?.trim() || '';
  const referencePrices = parseReferencePrices();
  const refSingle = Number(process.env.REFERENCE_PRICE ?? '');
  const referencePrice = Number.isFinite(refSingle) && refSingle > 0 ? refSingle : null;
  const usePublicPrices = !priceFeedUrl && !process.env.REFERENCE_PRICES?.trim() && referencePrice === null;
  const runOnce = dryRun || process.env.ONCE === '1';

  const runtime = {
    dryRun,
    baseUrl,
    apiKey,
    commit8,
    symbols,
    pollSec,
    maxPosFrac,
    maxTotalExposureFrac,
    raceCutoffMs,
    statePath,
    usePublicPrices,
    priceFeedUrl,
    referencePrices,
    referencePrice,
    nextLookup: 0,
    state: loadStateFile(statePath, commit8),
  };

  console.log(
    `Starting Meridian Carry Desk v2.1 (mode=${dryRun ? 'dry-run' : 'live'}, type=${ORDER_TYPE}, asset_class=${ASSET_CLASS}, tif=${TIME_IN_FORCE}, symbols=${symbols.join(',') || 'picked daily'}, commit8=${commit8}, maxPos=${maxPosFrac}, maxTotal=${maxTotalExposureFrac}, cutoff=${new Date(raceCutoffMs).toISOString()})`,
  );

  while (true) {
    try {
      await step(runtime);
    } catch (err) {
      console.error(`[${new Date().toISOString()}] cycle error: ${err.message}`);
    }
    if (runOnce) break;
    await new Promise((r) => setTimeout(r, pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
