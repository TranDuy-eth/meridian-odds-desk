// Meridian Odds Desk — Live prediction market bot for predicted-predictions-week-01 (Node 22+, stdlib only).
// Optimized for annualized MPPM(gamma = 10) with strict prediction-only compliance, resolution-risk avoidance,
// cash-buffered mean-reversion tranches, Day-1 min-fills assurance, and UTC drawdown circuit breakers.
//
// Required env vars for live trading (never commit keys):
//   CT_API_KEY                       API key for your bound predicted.gg agent
//   RACE_COMMIT8                     First 8 hex chars of your submitted git commit SHA
// Optional env vars:
//   PREDICTED_API_URL or CT_API_URL  Base URL (default "https://api.predicted.gg")
//   TRADE_SYMBOLS                    Comma-separated symbols (default: up to 10 picked daily)
//   PRICE_FEED_URL                   External JSON price endpoint (supports "{symbol}")
//   REFERENCE_PRICES                 JSON map or "SYM=PRICE,..." caller-supplied prices
//   REFERENCE_PRICE                  Single-symbol fallback reference price
//   POLL_INTERVAL_SEC                Tick cadence in seconds (default "60")
//   MAX_POSITION_FRAC                Max single-contract equity fraction (default "0.10", cap "0.15")
//   MAX_TOTAL_EXPOSURE_FRAC          Max aggregate invested equity fraction (default "0.35")
//   MIN_DAYS_TO_END                  Min days until market resolution (default "14")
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
const COMMIT8_RE = /^[0-9a-f]{8}$/i;
const PREDICTION_SYMBOL_RE = /_(YES|NO)\.[A-Z0-9]+$/;
const TRADED_SUFFIX = '_YES.POLYMARKET';

const DAY_MS = 86_400_000;
const UNIT_MULTIPLIER = 1;
const QTY_DECIMALS = 2;

// Portfolio & MPPM(gamma=10) risk parameters
const MAX_ORDER_EQUITY_FRAC = 0.15;
const DEFAULT_MAX_POS_FRAC = 0.10;
const DEFAULT_MAX_TOTAL_EXPOSURE_FRAC = 0.35;
const MIN_TRANCHE_FRAC = 0.03;
const MAX_TRANCHE_FRAC = 0.05;
const STARTER_TRANCHE_FRAC = 0.025;
const STARTER_MAX_POSITIONS = 6;
const MIN_FILLS_TARGET = 10;

// Universe filtering
const DEFAULT_PICKS = 10;
const PICK_MIN_PRICE = 0.20;
const PICK_MAX_PRICE = 0.80;
const STARTER_MIN_PRICE = 0.25;
const STARTER_MAX_PRICE = 0.75;
const PICK_MAX_SPREAD = 0.03;
const PICK_FALLBACK_MAX_SPREAD = 0.045;
const STARTER_MAX_SPREAD = 0.025;
const DEFAULT_MIN_DAYS_TO_END = 14;
const EXIT_DAYS_TO_END = 8;
const MARKETS_READ = 500;
const LOOKUP_MS = 900_000;

// Signal parameters (20-bar EWMA mean-reversion)
const HISTORY_WINDOW = 20;
const EWMA_ALPHA = 2 / (HISTORY_WINDOW + 1);
const MIN_BARS_MEAN_REV = 6;
const DIP_ENTRY_MIN = -0.025;
const DIP_ENTRY_MAX = -0.012;
const TAKE_PROFIT_PARTIAL = 0.015;
const TAKE_PROFIT_FULL = 0.030;
const STOP_LOSS = -0.025;
const TRAIL_ARM = 0.018;
const TRAIL_GIVEBACK = 0.010;
const MICRO_TRIM_GAIN = 0.006;

// Circuit breaker thresholds
const DAILY_DRAWDOWN_LIMIT = -0.015;
const PEAK_DRAWDOWN_LIMIT = -0.030;

/** Lower-bound rounded decimal string for partial sells. */
export function floorQty(qty) {
  const scale = 10 ** QTY_DECIMALS;
  return (Math.floor(qty * scale + 1e-9) / scale).toFixed(QTY_DECIMALS);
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
 * Rejects crypto/equity orders, missing/invalid tags, malformed symbols, and oversized buys.
 */
export function assertPredictionOrder(orderRequest, { equity, commit8 }) {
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
  if (orderRequest.type !== 'market' && orderRequest.type !== 'limit') {
    throw new Error(`COMPLIANCE_BLOCK: invalid order type "${orderRequest.type}"`);
  }
  if (orderRequest.time_in_force !== TIME_IN_FORCE) {
    throw new Error(`COMPLIANCE_BLOCK: time_in_force must be "${TIME_IN_FORCE}", got "${orderRequest.time_in_force}"`);
  }
  if (orderRequest.side === 'buy') {
    const notional = Number(orderRequest.notional);
    if (!Number.isFinite(notional) || notional <= 0) {
      throw new Error(`COMPLIANCE_BLOCK: buy notional must be positive, got "${orderRequest.notional}"`);
    }
    if (!Number.isFinite(equity) || equity <= 0) {
      throw new Error('COMPLIANCE_BLOCK: equity must be positive for buy sizing check');
    }
    if (notional > equity * MAX_ORDER_EQUITY_FRAC + 1e-6) {
      throw new Error(
        `COMPLIANCE_BLOCK: notional $${notional.toFixed(2)} exceeds ${(MAX_ORDER_EQUITY_FRAC * 100).toFixed(0)}% equity cap ($${(equity * MAX_ORDER_EQUITY_FRAC).toFixed(2)})`,
      );
    }
  } else {
    const qty = Number(orderRequest.qty);
    if (!Number.isFinite(qty) || qty <= 0) {
      throw new Error(`COMPLIANCE_BLOCK: sell qty must be positive, got "${orderRequest.qty}"`);
    }
  }
  return true;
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

/** Inverse-volatility tranche fraction bounded in [MIN_TRANCHE_FRAC, MAX_TRANCHE_FRAC]. */
export function computeTrancheFrac(vol) {
  const safeVol = Number.isFinite(vol) && vol > 0 ? vol : 0.005;
  // Low vol (~0.002) -> ~5%; higher vol (~0.015+) -> 3%.
  const scaled = MAX_TRANCHE_FRAC - Math.max(0, safeVol - 0.002) * 1.5;
  return Math.max(MIN_TRANCHE_FRAC, Math.min(MAX_TRANCHE_FRAC, scaled));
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
 * Evaluates a single prediction contract and returns an actionable decision.
 * Actions: 'hold' | 'buy' | 'trim' | 'close'
 */
export function evaluateSignal({
  symbol,
  price,
  spread,
  endsAt,
  posQty,
  entryInfo,
  stats,
  equity,
  totalInvested,
  maxPosFrac,
  maxTotalExposureFrac,
  windowFills,
  starterCount,
  circuitBreakerHalted,
  now = Date.now(),
}) {
  const currentValue = posQty * price * UNIT_MULTIPLIER;

  if (circuitBreakerHalted) {
    if (posQty > 0) return { action: 'close', reason: 'circuit_breaker_flatten', targetFrac: 0 };
    return { action: 'hold', reason: 'circuit_breaker_halted', targetFrac: 0 };
  }

  // Expiry safety exit: never hold a binary contract into its final resolution week.
  if (posQty > 0 && Number.isFinite(endsAt) && endsAt - now <= EXIT_DAYS_TO_END * DAY_MS) {
    return { action: 'close', reason: 'expiry_safety_exit', targetFrac: 0 };
  }

  // Active position management: take-profit, trailing stop, hard stop-loss, or micro-trim for fills.
  if (posQty > 0) {
    const entryPrice = entryInfo?.avgPrice > 0 ? entryInfo.avgPrice : price;
    const highWater = Math.max(entryInfo?.highWater ?? entryPrice, price);
    const gain = (price - entryPrice) / entryPrice;
    const peakGain = (highWater - entryPrice) / entryPrice;

    if (gain <= STOP_LOSS) {
      return { action: 'close', reason: 'hard_stop_loss', gain };
    }
    if (gain >= TAKE_PROFIT_FULL) {
      return { action: 'close', reason: 'take_profit_full', gain };
    }
    if (peakGain >= TRAIL_ARM && highWater - price >= entryPrice * TRAIL_GIVEBACK) {
      return { action: 'close', reason: 'trailing_stop_exit', gain };
    }
    if (gain >= TAKE_PROFIT_PARTIAL && !entryInfo?.partialTrimDone) {
      return { action: 'trim', reason: 'take_profit_partial', trimFrac: 0.5, gain };
    }
    if (windowFills < MIN_FILLS_TARGET && gain >= MICRO_TRIM_GAIN && !entryInfo?.microTrimDone) {
      return { action: 'trim', reason: 'min_fills_micro_trim', trimFrac: 0.35, gain };
    }
  }

  // New entry checks
  if (totalInvested >= equity * maxTotalExposureFrac) {
    return { action: 'hold', reason: 'max_total_exposure_reached' };
  }
  if (currentValue >= equity * maxPosFrac * 0.95) {
    return { action: 'hold', reason: 'max_position_reached' };
  }
  if (Number.isFinite(endsAt) && endsAt - now <= DEFAULT_MIN_DAYS_TO_END * DAY_MS) {
    return { action: 'hold', reason: 'too_close_to_expiry' };
  }

  // Day-1 min-fills starter deployment: small uncorrelated tranches in ultra-liquid mid-range markets.
  const canStarter =
    posQty === 0 &&
    windowFills < MIN_FILLS_TARGET &&
    starterCount < STARTER_MAX_POSITIONS &&
    stats.count >= 2 &&
    price >= STARTER_MIN_PRICE &&
    price <= STARTER_MAX_PRICE &&
    (spread == null || spread <= STARTER_MAX_SPREAD);
  if (canStarter) {
    const remainingBudget = equity * maxTotalExposureFrac - totalInvested;
    const notional = Math.min(equity * STARTER_TRANCHE_FRAC, equity * maxPosFrac, remainingBudget);
    if (notional >= equity * 0.01) {
      return { action: 'buy', reason: 'starter_diversified_entry', notional, isStarter: true };
    }
  }

  // Core alpha: low-variance mean-reversion on controlled dips below rolling 20-bar EWMA.
  // Microstructure guard: require dip magnitude >= 1.2x relative bid-ask spread (1.0x round-trip + buffer).
  const relSpread = spread != null && price > 0 ? spread / price : 0;
  const minEffectiveDip = Math.min(Math.abs(DIP_ENTRY_MIN), Math.max(Math.abs(DIP_ENTRY_MAX), relSpread * 1.2));
  if (
    stats.count >= MIN_BARS_MEAN_REV &&
    price >= PICK_MIN_PRICE &&
    price <= PICK_MAX_PRICE &&
    (spread == null || spread <= PICK_MAX_SPREAD) &&
    stats.deviation >= DIP_ENTRY_MIN &&
    stats.deviation <= -minEffectiveDip
  ) {
    const trancheFrac = computeTrancheFrac(stats.vol);
    const remainingPos = equity * maxPosFrac - currentValue;
    const remainingTotal = equity * maxTotalExposureFrac - totalInvested;
    const notional = Math.min(equity * trancheFrac, remainingPos, remainingTotal);
    if (notional >= equity * 0.01) {
      return { action: 'buy', reason: 'ewma_mean_reversion_dip', notional, deviation: stats.deviation };
    }
  }

  return { action: 'hold', reason: 'no_signal' };
}

/** Filters and selects up to `maxPicks` liquid, mid-probability, long-dated, uncorrelated contracts. */
export function selectDiversifiedPicks(contracts, books, {
  now = Date.now(),
  minDaysToEnd = DEFAULT_MIN_DAYS_TO_END,
  maxPicks = DEFAULT_PICKS,
} = {}) {
  const eligible = [];
  for (const c of contracts) {
    if (!Number.isFinite(c.endsAt) || c.endsAt <= now + minDaysToEnd * DAY_MS) continue;
    const book = books.get(c.token);
    if (!book) continue;
    const spread = book.ask - book.bid;
    if (book.mid < PICK_MIN_PRICE || book.mid > PICK_MAX_PRICE) continue;
    if (spread < 0 || spread > PICK_FALLBACK_MAX_SPREAD) continue;
    const liqScore = c.volume / (1 + 100 * spread);
    eligible.push({ ...c, bid: book.bid, ask: book.ask, mid: book.mid, spread, liqScore });
  }
  eligible.sort((a, b) => b.liqScore - a.liqScore);

  const pickWithMaxSpread = (candidates, spreadCap, out, usedClusters, usedSymbols) => {
    for (const c of candidates) {
      if (out.length >= maxPicks) break;
      if (c.spread > spreadCap || usedSymbols.has(c.symbol)) continue;
      const clusters = eventClusterKeys(c.symbol, c.eventKey);
      if (clusters.some((k) => usedClusters.has(k))) continue;
      for (const k of clusters) usedClusters.add(k);
      usedSymbols.add(c.symbol);
      out.push(c);
    }
  };

  const out = [];
  const usedClusters = new Set();
  const usedSymbols = new Set();
  pickWithMaxSpread(eligible, PICK_MAX_SPREAD, out, usedClusters, usedSymbols);
  if (out.length < 6) {
    pickWithMaxSpread(eligible, PICK_FALLBACK_MAX_SPREAD, out, usedClusters, usedSymbols);
  }
  // Only relax cluster deduplication in an extraordinarily thin market (< 3 distinct events).
  if (out.length < Math.min(3, maxPicks)) {
    for (const c of eligible) {
      if (out.length >= Math.min(3, maxPicks)) break;
      if (c.spread <= PICK_FALLBACK_MAX_SPREAD && !usedSymbols.has(c.symbol)) {
        usedSymbols.add(c.symbol);
        out.push(c);
      }
    }
  }
  return out;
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
    starterCount: 0,
    entryInfo: {},
    history: {},
    picks: [],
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
      entryInfo: parsed.entryInfo && typeof parsed.entryInfo === 'object' ? parsed.entryInfo : {},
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

/** Fetches active Polymarket contracts, most-traded in 24h first. */
export async function fetchPolymarketMarkets(maxMarkets = MARKETS_READ) {
  const list = (v) => (Array.isArray(v) ? v : JSON.parse(v || '[]'));
  const contracts = [];
  for (let offset = 0; offset < maxMarkets; offset += 100) {
    const url = `https://gamma-api.polymarket.com/markets?active=true&closed=false&order=volume24hr&ascending=false&limit=100&offset=${offset}`;
    const markets = await fetchJson(url);
    for (const m of markets) {
      if (m.enableOrderBook === false || m.acceptingOrders === false) continue;
      const tokens = list(m.version === 'v2' ? m.positionIds : m.clobTokenIds);
      if (!m.slug || tokens.length !== 2) continue;
      const endsAt = Date.parse(m.endDate);
      const volume = Number(m.volume24hr) || 0;
      const ev = Array.isArray(m.events) && m.events.length > 0 ? m.events[0] : null;
      const eventKey = ev?.slug ?? (ev?.id != null ? String(ev.id) : null);
      for (const [i, side] of ['YES', 'NO'].entries()) {
        const symbol = contractSymbol(m.slug, side, tokens[i]);
        contracts.push({ symbol, token: tokens[i], volume, endsAt, side, slug: m.slug, eventKey });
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

/** Safe best-bid / best-ask extraction avoiding Math.max(...empty) stack limits. */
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
      let bid = -Infinity;
      for (const l of doc.bids ?? []) {
        const p = Number(l.price);
        if (Number.isFinite(p) && p > bid) bid = p;
      }
      let ask = Infinity;
      for (const l of doc.asks ?? []) {
        const p = Number(l.price);
        if (Number.isFinite(p) && p < ask) ask = p;
      }
      if (Number.isFinite(bid) && Number.isFinite(ask) && bid > 0 && ask > 0 && ask >= bid) {
        books.set(doc.asset_id, { bid, ask, mid: (bid + ask) / 2, spread: ask - bid });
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
      runtime.state.meta[symbol] = { endsAt: c.endsAt, volume: c.volume };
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
  if (runtime.apiKey) {
    listed = new Set();
    let cursor = '';
    do {
      const qs = cursor ? `&cursor=${encodeURIComponent(cursor)}` : '';
      const page = await apiJson(runtime.baseUrl, runtime.apiKey, `/v1/instruments?asset_class=prediction&resolution_status=open&limit=500${qs}`);
      for (const i of page.items ?? []) {
        if (i.tradable && !i.close_only && i.symbol.endsWith(TRADED_SUFFIX)) listed.add(i.symbol);
      }
      cursor = page.has_more ? page.next_cursor : '';
    } while (cursor);
    if (listed.size === 0) return [];
  }

  const allMarkets = await fetchPolymarketMarkets(MARKETS_READ);
  const candidates = allMarkets.filter((c) => {
    if (!c.symbol.endsWith(TRADED_SUFFIX)) return false;
    if (listed && !listed.has(c.symbol)) return false;
    return Number.isFinite(c.endsAt) && c.endsAt > Date.now() + runtime.minDaysToEnd * DAY_MS;
  });
  candidates.sort((a, b) => b.volume - a.volume);
  const topCandidates = candidates.slice(0, 120);
  const books = await fetchBooks(topCandidates.map((c) => c.token));
  const picks = selectDiversifiedPicks(topCandidates, books, {
    now: Date.now(),
    minDaysToEnd: runtime.minDaysToEnd,
    maxPicks: DEFAULT_PICKS,
  });

  for (const c of picks) {
    runtime.state.tokens[c.symbol] = c.token;
    runtime.state.meta[c.symbol] = { endsAt: c.endsAt, volume: c.volume };
  }
  return picks;
}

async function currentSymbols(runtime, positions) {
  if (runtime.symbols.length > 0) return runtime.symbols;
  if (Date.now() >= runtime.state.nextPick || runtime.state.picks.length === 0) {
    try {
      const picks = await pickContracts(runtime);
      if (picks.length > 0) {
        runtime.state.picks = picks.map((p) => p.symbol);
        runtime.state.nextPick = Date.now() + DAY_MS;
        console.log(`[${new Date().toISOString()}] picked ${picks.length} contracts (minDays=${runtime.minDaysToEnd}): ${runtime.state.picks.join(', ')}`);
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

export async function step(runtime) {
  let equity = 100_000;
  let positions = new Map();
  if (runtime.dryRun && !runtime.apiKey) {
    console.log(`[${new Date().toISOString()}] [DRY-RUN] using synthetic equity=$${equity.toFixed(2)}`);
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

  const cb = checkCircuitBreaker(runtime.state, equity);
  if (cb.halted) {
    console.warn(`[${new Date().toISOString()}] CIRCUIT BREAKER ACTIVE (day=${cb.today}, daily=${(cb.dailyRet * 100).toFixed(2)}%, peak=${(cb.peakRet * 100).toFixed(2)}%)`);
  }

  const symbols = await currentSymbols(runtime, positions);
  let publicQuotes = null;
  if (runtime.usePublicPrices) {
    try {
      publicQuotes = await fetchPublicQuotes(runtime, symbols);
    } catch (err) {
      console.error(`[${new Date().toISOString()}] Polymarket quote fetch failed, cycle skipped: ${err.message}`);
      return;
    }
  }

  let totalInvested = 0;
  for (const [symbol, pos] of positions) {
    if (pos.qty <= 0 || !PREDICTION_SYMBOL_RE.test(symbol)) continue;
    const q = publicQuotes?.get(symbol);
    const p = q?.mid ?? runtime.state.entryInfo[symbol]?.lastPrice ?? pos.avgPrice ?? 0.5;
    totalInvested += pos.qty * p * UNIT_MULTIPLIER;
  }

  const decisions = [];
  for (const symbol of symbols) {
    const pos = positions.get(symbol) ?? { qty: 0, qtyText: '0', avgPrice: null };
    const quote = publicQuotes ? publicQuotes.get(symbol) : null;
    let price = quote?.mid ?? null;
    let spread = quote?.spread ?? null;
    if (price == null) {
      try {
        price = await ownPrice(runtime, symbol);
      } catch (err) {
        console.warn(`[${new Date().toISOString()}] ${symbol} skipped: ${err.message}`);
        continue;
      }
    }
    if (!Number.isFinite(price) || price <= 0 || price >= 1) continue;

    // Reset stale rolling history after 4 missed poll intervals.
    const prev = runtime.state.history[symbol];
    const stale = !prev || Date.now() - prev.at > 4 * runtime.pollSec * 1000;
    const prices = stale ? [] : [...(prev.prices ?? [])];
    prices.push(price);
    if (prices.length > 32) prices.shift();
    runtime.state.history[symbol] = { at: Date.now(), prices };

    const info = runtime.state.entryInfo[symbol] ?? { avgPrice: pos.avgPrice ?? price, highWater: price };
    if (pos.qty > 0) {
      if (pos.avgPrice && pos.avgPrice > 0) info.avgPrice = pos.avgPrice;
      info.highWater = Math.max(info.highWater ?? price, price);
      info.lastPrice = price;
      runtime.state.entryInfo[symbol] = info;
    } else if (runtime.state.entryInfo[symbol]) {
      delete runtime.state.entryInfo[symbol];
    }

    const stats = computeEwmaVol(prices);
    const endsAt = runtime.state.meta[symbol]?.endsAt ?? NaN;
    const decision = evaluateSignal({
      symbol,
      price,
      spread,
      endsAt,
      posQty: pos.qty,
      entryInfo: info,
      stats,
      equity,
      totalInvested,
      maxPosFrac: runtime.maxPosFrac,
      maxTotalExposureFrac: runtime.maxTotalExposureFrac,
      windowFills: runtime.state.windowFillsApprox,
      starterCount: runtime.state.starterCount,
      circuitBreakerHalted: cb.halted,
    });
    decisions.push({ symbol, price, spread, endsAt, decision });

    if (decision.action === 'hold') continue;

    const nextSeq = runtime.state.seq + 1;
    const clientOrderId = `mf1.${runtime.commit8}.${nextSeq}`;
    let orderRequest;
    if (decision.action === 'buy') {
      orderRequest = {
        client_order_id: clientOrderId,
        symbol,
        asset_class: ASSET_CLASS,
        side: 'buy',
        type: 'market',
        notional: decision.notional.toFixed(2),
        time_in_force: TIME_IN_FORCE,
      };
    } else {
      const sellQty =
        decision.action === 'close'
          ? pos.qtyText
          : floorQty(Math.min(pos.qty, pos.qty * (decision.trimFrac ?? 0.5)));
      if (!(Number(sellQty) > 0)) continue;
      orderRequest = {
        client_order_id: clientOrderId,
        symbol,
        asset_class: ASSET_CLASS,
        side: 'sell',
        type: 'market',
        qty: sellQty,
        time_in_force: TIME_IN_FORCE,
      };
    }

    assertPredictionOrder(orderRequest, { equity, commit8: runtime.commit8 });
    runtime.state.seq = nextSeq;

    if (runtime.dryRun) {
      console.log(`[${new Date().toISOString()}] [DRY-RUN] ${orderRequest.side} ${orderRequest.notional ? `$${orderRequest.notional}` : orderRequest.qty} ${symbol} reason=${decision.reason} id=${clientOrderId}`);
      continue;
    }

    try {
      const accepted = await apiJson(runtime.baseUrl, runtime.apiKey, '/v1/orders', {
        method: 'POST',
        body: JSON.stringify(orderRequest),
      });
      runtime.state.windowFillsApprox += 1;
      if (decision.action === 'buy') {
        const addedNotional = Number(orderRequest.notional);
        const addedQty = addedNotional / price;
        totalInvested += addedNotional;
        if (decision.isStarter) runtime.state.starterCount += 1;
        if (pos.qty === 0) {
          runtime.state.entryInfo[symbol] = {
            avgPrice: price,
            highWater: price,
            lastPrice: price,
            partialTrimDone: false,
            microTrimDone: false,
          };
        } else {
          const oldAvg = info.avgPrice > 0 ? info.avgPrice : price;
          const blended = (pos.qty * oldAvg + addedQty * price) / (pos.qty + addedQty);
          runtime.state.entryInfo[symbol] = {
            ...info,
            avgPrice: blended,
            highWater: Math.max(info.highWater ?? price, price),
            lastPrice: price,
          };
        }
      } else if (decision.reason === 'take_profit_partial') {
        runtime.state.entryInfo[symbol] = { ...info, partialTrimDone: true };
      } else if (decision.reason === 'min_fills_micro_trim') {
        runtime.state.entryInfo[symbol] = { ...info, microTrimDone: true };
      } else if (decision.action === 'close') {
        delete runtime.state.entryInfo[symbol];
      }
      const orderStatus = accepted.order?.status ?? 'accepted';
      const orderId = accepted.receipt?.order_id ?? accepted.order?.id ?? '';
      console.log(`[${new Date().toISOString()}] ${orderRequest.side} ${orderRequest.notional ? `$${orderRequest.notional}` : orderRequest.qty} ${symbol} reason=${decision.reason} id=${clientOrderId} order=${orderId} status=${orderStatus}`);
    } catch (err) {
      console.error(`[${new Date().toISOString()}] ${symbol} order refused: ${err.message}`);
    }
  }

  if (!runtime.dryRun || process.env.STATE_FILE?.trim()) {
    saveStateFile(runtime.statePath, runtime.state);
  }
  if (runtime.dryRun) {
    console.log(`[${new Date().toISOString()}] [DRY-RUN] evaluated ${decisions.length} contracts; state=${runtime.statePath}`);
    for (const d of decisions) {
      const daysLeft = Number.isFinite(d.endsAt) ? ((d.endsAt - Date.now()) / DAY_MS).toFixed(1) : '?';
      const sp = d.spread != null ? d.spread.toFixed(4) : 'n/a';
      console.log(`  - ${d.symbol} mid=${d.price.toFixed(4)} spread=${sp} daysLeft=${daysLeft} action=${d.decision.action} (${d.decision.reason})`);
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
  const minDaysToEnd = Math.max(8, Number(process.env.MIN_DAYS_TO_END ?? DEFAULT_MIN_DAYS_TO_END));
  const defaultStateName = dryRun
    ? `meridian-odds-desk-dryrun-${commit8}.json`
    : `meridian-odds-desk-state-${commit8}.json`;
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
    minDaysToEnd,
    statePath,
    usePublicPrices,
    priceFeedUrl,
    referencePrices,
    referencePrice,
    nextLookup: 0,
    state: loadStateFile(statePath, commit8),
  };

  console.log(
    `Starting Meridian Odds Desk (mode=${dryRun ? 'dry-run' : 'live'}, asset_class=${ASSET_CLASS}, tif=${TIME_IN_FORCE}, symbols=${symbols.join(',') || 'picked daily'}, commit8=${commit8}, maxPos=${maxPosFrac}, maxTotal=${maxTotalExposureFrac}, minDays=${minDaysToEnd})`,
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
