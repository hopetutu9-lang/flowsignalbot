import type { Candle, SignalRecord } from "./types";

/**
 * Pure SMC analysis (no database, no network, no clock). Every decision uses CLOSED candles
 * only and indexes strictly <= the latest closed candle, so a result computed at time t never
 * changes when later candles arrive (no look-ahead, no repainting). The same function drives
 * the live scanner and the backtester.
 *
 * Sequence required for a valid setup (all on the setup timeframe unless noted):
 *   HTF (4H) structure  ->  1H confirmation  ->  liquidity sweep (wick through a confirmed
 *   swing, close back through it)  ->  BOS/CHoCH AFTER the sweep  ->  order block formed by
 *   that displacement  ->  first retest of the block  ->  confirmation candle that closes
 *   AFTER the retest candle  ->  entry not chasing.
 */

export type TradeDirection = "LONG" | "SHORT";
type Trend = "bullish" | "bearish" | "neutral";

export interface SmcOptions {
  directionTimeframe?: string;
  confirmationTimeframe?: string;
  setupTimeframe?: string;
  /** Single Take Profit as a multiple of the entry-to-SL risk (default 2R). */
  takeProfitRR?: number;
  /** HTF (4H + mandatory 1H) structure requirement. Default true. */
  structureFilter?: boolean;
  orderBlockFilter?: boolean;
  liquiditySweepFilter?: boolean;
  /** Latest traded price, used ONLY to reject entries after price already ran away. */
  livePrice?: number;
  /** Maximum distance between live price and the confirmation close, in multiples of risk. */
  maxDriftR?: number;
  /** Maximum distance of the entry beyond the order block, in ATRs. */
  maxChaseAtr?: number;
  minRiskPct?: number;
  maxRiskPct?: number;
  /** Internal: used when the HTF structure filter is off and both directions are tried. */
  forceDirection?: TradeDirection;
}

export interface SmcResult extends Omit<SignalRecord, "id" | "createdAt"> {
  /** Stable identity of the setup (sweep candle + break candle) used to de-duplicate signals. */
  setupKey?: string;
  /** Open time of the confirmation candle that produced the signal (backtester entry time). */
  signalTime?: number;
}

interface Pivot { index: number; price: number }

const SPAN = 2;

export function atr(candles: Candle[], period = 14): number {
  if (candles.length < 2) return 0;
  const start = Math.max(1, candles.length - period);
  let sum = 0;
  let count = 0;
  for (let i = start; i < candles.length; i += 1) {
    const c = candles[i]!;
    const prev = candles[i - 1]!.close;
    sum += Math.max(c.high - c.low, Math.abs(c.high - prev), Math.abs(c.low - prev));
    count += 1;
  }
  return count ? sum / count : 0;
}

/** Confirmed swing points. A pivot at index i is only known once `span` candles followed it. */
export function swings(candles: Candle[], span = SPAN, minAtrFraction = 0.4): { highs: Pivot[]; lows: Pivot[] } {
  const highs: Pivot[] = [];
  const lows: Pivot[] = [];
  const typical = atr(candles);
  for (let i = span; i < candles.length - span; i += 1) {
    const c = candles[i]!;
    let isHigh = true;
    let isLow = true;
    let lowestAround = c.low;
    let highestAround = c.high;
    for (let k = i - span; k <= i + span; k += 1) {
      if (k === i) continue;
      const o = candles[k]!;
      if (!(c.high > o.high)) isHigh = false;
      if (!(c.low < o.low)) isLow = false;
      lowestAround = Math.min(lowestAround, o.low);
      highestAround = Math.max(highestAround, o.high);
    }
    // "Genuine" swings only: the swing must stand out from its neighbourhood by a meaningful amount.
    if (isHigh && c.high - lowestAround >= typical * minAtrFraction) highs.push({ index: i, price: c.high });
    if (isLow && highestAround - c.low >= typical * minAtrFraction) lows.push({ index: i, price: c.low });
  }
  return { highs, lows };
}

/** Market structure from the last two swing highs and last two swing lows (HH/HL vs LH/LL). */
export function structure(candles: Candle[]): { trend: Trend; label: string } {
  if (candles.length < 20) return { trend: "neutral", label: "insufficient data" };
  const { highs, lows } = swings(candles);
  if (highs.length < 2 || lows.length < 2) return { trend: "neutral", label: "not enough swings" };
  const [h1, h2] = highs.slice(-2) as [Pivot, Pivot];
  const [l1, l2] = lows.slice(-2) as [Pivot, Pivot];
  const hh = h2.price > h1.price;
  const hl = l2.price > l1.price;
  if (hh && hl) return { trend: "bullish", label: "HH + HL" };
  if (!hh && !hl) return { trend: "bearish", label: "LH + LL" };
  return { trend: "neutral", label: `${hh ? "HH" : "LH"} + ${hl ? "HL" : "LL"} (mixed)` };
}

function ema(candles: Candle[], period: number): number {
  const k = 2 / (period + 1);
  let value = candles[0]!.close;
  for (let i = 1; i < candles.length; i += 1) value = candles[i]!.close * k + value * (1 - k);
  return value;
}

interface Sweep { index: number; breachIndex: number; level: number; extreme: number; pivotIndex: number }

/**
 * Most recent liquidity sweep: a wick trades through a confirmed swing and a candle CLOSES back
 * on the original side within three candles. Only the FIRST breach of a swing counts, so one
 * level can never produce two sweeps, and a level that was broken and held is not a sweep.
 */
export function findSweep(c: Candle[], direction: TradeDirection, maxAge = 30): Sweep | null {
  const last = c.length - 1;
  const { highs, lows } = swings(c);
  const pool = direction === "LONG" ? lows : highs;
  let best: Sweep | null = null;
  for (const pivot of pool.slice(-10)) {
    const confirmedAt = pivot.index + SPAN;
    const level = pivot.price;
    let breach = -1;
    for (let j = confirmedAt + 1; j <= last; j += 1) {
      const candle = c[j]!;
      if (direction === "LONG" ? candle.low < level : candle.high > level) { breach = j; break; }
    }
    if (breach < 0) continue;
    let reclaim = -1;
    let extreme = direction === "LONG" ? Infinity : -Infinity;
    for (let k = breach; k <= Math.min(last, breach + 2); k += 1) {
      const candle = c[k]!;
      extreme = direction === "LONG" ? Math.min(extreme, candle.low) : Math.max(extreme, candle.high);
      if (direction === "LONG" ? candle.close > level : candle.close < level) { reclaim = k; break; }
    }
    if (reclaim < 0 || reclaim < last - maxAge) continue;
    if (!best || reclaim > best.index) best = { index: reclaim, breachIndex: breach, level, extreme, pivotIndex: pivot.index };
  }
  return best;
}

interface Break { kind: "BOS" | "CHoCH"; index: number; level: number }

/**
 * First close beyond the most recent confirmed swing (high for LONG, low for SHORT) that
 * occurs after `after`. When `beforeIndex` is given only swings formed before that index
 * qualify (the structure that existed before the sweep).
 */
export function findBreak(
  c: Candle[],
  direction: TradeDirection,
  after: number,
  beforeIndex: number,
  priorTrend: Trend,
  maxLag = 20,
): Break | null {
  const { highs, lows } = swings(c);
  const pool = (direction === "LONG" ? highs : lows).filter((p) => p.index < beforeIndex);
  const pivot = pool.at(-1);
  if (!pivot) return null;
  const typical = atr(c.slice(0, after + 1));
  const margin = typical * 0.05;
  for (let e = after + 1; e <= Math.min(c.length - 1, after + maxLag); e += 1) {
    const close = c[e]!.close;
    if (direction === "LONG" ? close > pivot.price + margin : close < pivot.price - margin) {
      const reversal = direction === "LONG" ? priorTrend === "bearish" : priorTrend === "bullish";
      return { kind: reversal ? "CHoCH" : "BOS", index: e, level: pivot.price };
    }
  }
  return null;
}

interface Block { index: number; low: number; high: number }

/** Last opposing candle before the displacement that produced the break. */
export function findOrderBlock(c: Candle[], direction: TradeDirection, from: number, event: number): Block | null {
  for (let i = event - 1; i >= Math.max(0, from); i -= 1) {
    const candle = c[i]!;
    const opposing = direction === "LONG" ? candle.close < candle.open : candle.close > candle.open;
    if (!opposing) continue;
    let displaced = false;
    for (let k = i + 1; k <= event; k += 1) {
      if (direction === "LONG" ? c[k]!.close > candle.high : c[k]!.close < candle.low) { displaced = true; break; }
    }
    if (displaced) return { index: i, low: candle.low, high: candle.high };
  }
  return null;
}

function resolveRR(value: unknown): number {
  return Number.isFinite(value) && Number(value) > 0 ? Number(value) : 2;
}

export function analyzeSmc(
  symbol: string,
  fourHourInput: Candle[],
  oneHourInput: Candle[],
  setupInput: Candle[],
  options: SmcOptions = {},
): SmcResult {
  if (options.structureFilter === false && !options.forceDirection) {
    const long = analyzeSmc(symbol, fourHourInput, oneHourInput, setupInput, { ...options, forceDirection: "LONG" });
    if (long.status === "accepted") return long;
    const short = analyzeSmc(symbol, fourHourInput, oneHourInput, setupInput, { ...options, forceDirection: "SHORT" });
    return short.status === "accepted" ? short : long;
  }
  const dirTf = (options.directionTimeframe ?? "4h").toUpperCase();
  const confTf = (options.confirmationTimeframe ?? "1h").toUpperCase();
  const setupTf = (options.setupTimeframe ?? "15m").toUpperCase();
  const needStructure = options.structureFilter !== false;
  const needBlock = options.orderBlockFilter !== false;
  const needSweep = options.liquiditySweepFilter !== false;
  const four = fourHourInput.filter((x) => x.closed);
  const one = oneHourInput.filter((x) => x.closed);
  const c = setupInput.filter((x) => x.closed);
  const reasons: string[] = [];
  const confirmations: string[] = [];
  const timeframe = `${dirTf} / ${confTf} / ${setupTf}`;
  const rr = resolveRR(options.takeProfitRR);
  const lastClose = c.at(-1)?.close ?? four.at(-1)?.close ?? 0;
  const reject = (direction: TradeDirection, message: string): SmcResult => {
    reasons.push(`Rejected: ${message}`);
    return { symbol, direction, status: "rejected", entry: lastClose, stopLoss: lastClose, takeProfit: null, timeframe, confirmations, reasons };
  };

  // ---- A. 4H direction ---------------------------------------------------------------
  let direction: TradeDirection = options.forceDirection ?? "LONG";
  if (needStructure) {
    if (four.length < 30) return reject(direction, `only ${four.length} closed ${dirTf} candles are available; 30 are required for structure analysis.`);
    const h4 = structure(four);
    if (h4.trend === "neutral") return reject(direction, `${dirTf} market structure is unclear (${h4.label}); no trade against unclear direction.`);
    direction = h4.trend === "bullish" ? "LONG" : "SHORT";
    confirmations.push(`${dirTf} market structure is ${h4.trend} (${h4.label}).`);

    // ---- B. 1H confirmation (mandatory) ----------------------------------------------
    if (one.length < 30) return reject(direction, `only ${one.length} closed ${confTf} candles are available; ${confTf} confirmation is mandatory (30 required).`);
    const h1 = structure(one);
    const want: Trend = direction === "LONG" ? "bullish" : "bearish";
    if (h1.trend !== "neutral" && h1.trend !== want) {
      return reject(direction, `${confTf} structure is ${h1.trend} (${h1.label}) and contradicts the ${dirTf} ${want} direction.`);
    }
    if (h1.trend === want) {
      confirmations.push(`${confTf} structure confirms the ${direction.toLowerCase()} direction (${h1.label}).`);
    } else {
      const mean = ema(one, 21);
      const side = one.at(-1)!.close;
      const ok = direction === "LONG" ? side > mean : side < mean;
      if (!ok) return reject(direction, `${confTf} structure is mixed (${h1.label}) and price is on the wrong side of the ${confTf} EMA21; confirmation missing.`);
      confirmations.push(`${confTf} structure is mixed (${h1.label}) but price holds the right side of the ${confTf} EMA21.`);
    }
  } else {
    reasons.push("Context: HTF structure filter is disabled; direction follows the setup-timeframe break.");
  }

  if (c.length < 60) return reject(direction, `only ${c.length} closed ${setupTf} candles are available; 60 are required.`);
  const last = c.length - 1;
  const typical = atr(c);
  if (!(typical > 0)) return reject(direction, `${setupTf} volatility could not be measured.`);

  // ---- C. Liquidity sweep ------------------------------------------------------------
  const sweep = findSweep(c, direction);
  if (sweep) {
    confirmations.push(`${setupTf} ${direction === "LONG" ? "sell-side" : "buy-side"} liquidity sweep: wick through ${sweep.level} and a candle closed back through it.`);
  } else if (needSweep) {
    return reject(direction, `no closed-candle ${direction === "LONG" ? "sell-side" : "buy-side"} liquidity sweep in the last 30 ${setupTf} candles.`);
  }

  // ---- D. BOS / CHoCH AFTER the sweep ------------------------------------------------
  const anchor = sweep ? sweep.index : Math.max(SPAN + 1, last - 25);
  const before = sweep ? sweep.breachIndex : anchor;
  const priorTrend = structure(c.slice(0, before)).trend;
  const event = findBreak(c, direction, anchor, before, priorTrend);
  if (!event) return reject(direction, `no ${direction === "LONG" ? "bullish" : "bearish"} BOS/CHoCH closed after the sweep.`);
  if (event.index < last - 25) return reject(direction, `the ${event.kind} is ${last - event.index} candles old; outdated structure break.`);
  confirmations.push(`${setupTf} ${event.kind} confirmed after the sweep (close beyond ${event.level}).`);

  // ---- E. Order block, mitigation and retest -----------------------------------------
  const blockFrom = sweep ? Math.max(0, sweep.breachIndex - 3) : Math.max(0, event.index - 12);
  const block = findOrderBlock(c, direction, blockFrom, event.index);
  let entryIndexRetest = -1;
  let signalCandle = c[last]!;
  if (block) {
    for (let i = block.index + 1; i <= last; i += 1) {
      if (direction === "LONG" ? c[i]!.close < block.low : c[i]!.close > block.high) {
        return reject(direction, `the order block (${block.low}-${block.high}) was invalidated by a close through it.`);
      }
    }
    for (let i = event.index + 1; i <= last; i += 1) {
      if (direction === "LONG" ? c[i]!.low <= block.high : c[i]!.high >= block.low) { entryIndexRetest = i; break; }
    }
    if (entryIndexRetest < 0) return reject(direction, "price has not returned to the order block yet.");
    if (entryIndexRetest === last) return reject(direction, "order block is being retested; waiting for the confirmation candle to close.");
    if (last - entryIndexRetest > 3) return reject(direction, `the order block was first retested ${last - entryIndexRetest} candles ago; it is mitigated or the entry is stale.`);
    const retest = c[entryIndexRetest]!;
    signalCandle = c[last]!;
    const mid = (block.low + block.high) / 2;
    const directional = direction === "LONG" ? signalCandle.close > signalCandle.open : signalCandle.close < signalCandle.open;
    const holds = direction === "LONG" ? signalCandle.close >= mid : signalCandle.close <= mid;
    if (!directional || !holds) return reject(direction, `the last closed ${setupTf} candle (after the retest) does not confirm the ${direction.toLowerCase()} entry.`);
    if (direction === "LONG" ? retest.close < block.low : retest.close > block.high) {
      return reject(direction, "the retest candle closed through the order block.");
    }
    confirmations.push(`Valid unmitigated ${setupTf} order block ${block.low}-${block.high}; retested once and confirmed by a later closed candle.`);
  } else if (needBlock) {
    return reject(direction, `no valid order block formed by the ${event.kind} displacement.`);
  } else if (event.index < last - 3) {
    return reject(direction, "the structure break is no longer fresh and no order block is required to wait for.");
  }

  // ---- F. Entry, risk, "moved too far" ------------------------------------------------
  const entry = signalCandle.close;
  const pad = Math.max(typical * 0.1, entry * 0.0005);
  const structuralLow = block ? block.low : (sweep ? sweep.extreme : c.slice(-10).reduce((m, x) => Math.min(m, x.low), Infinity));
  const structuralHigh = block ? block.high : (sweep ? sweep.extreme : c.slice(-10).reduce((m, x) => Math.max(m, x.high), -Infinity));
  const stopLoss = direction === "LONG"
    ? Math.min(structuralLow, sweep ? sweep.extreme : structuralLow) - pad
    : Math.max(structuralHigh, sweep ? sweep.extreme : structuralHigh) + pad;
  const risk = Math.abs(entry - stopLoss);
  const riskPct = (risk / entry) * 100;
  if (direction === "LONG" ? stopLoss >= entry : stopLoss <= entry) return reject(direction, "stop loss is not on the protective side of the entry.");
  if (riskPct < (options.minRiskPct ?? 0.1)) return reject(direction, `risk distance ${riskPct.toFixed(3)}% is too small to be tradable after fees and slippage.`);
  if (riskPct > (options.maxRiskPct ?? 3)) return reject(direction, `risk distance ${riskPct.toFixed(2)}% is excessive; the entry is too far from structure.`);
  if (block) {
    const beyond = direction === "LONG" ? entry - block.high : block.low - entry;
    if (beyond > typical * (options.maxChaseAtr ?? 1)) return reject(direction, "price already moved too far from the order block before confirmation.");
  }
  if (Number.isFinite(options.livePrice) && Number(options.livePrice) > 0) {
    const drift = Math.abs(Number(options.livePrice) - entry);
    if (drift > risk * (options.maxDriftR ?? 0.35)) return reject(direction, `live price is ${(drift / risk).toFixed(2)}R away from the confirmation close; entering now would chase the move.`);
  }

  const takeProfit = direction === "LONG" ? entry + risk * rr : entry - risk * rr;
  reasons.push("Accepted: all mandatory SMC conditions passed on closed candles.");
  return {
    symbol,
    direction,
    status: "accepted",
    entry,
    stopLoss,
    takeProfit,
    timeframe,
    confirmations,
    reasons,
    setupKey: [symbol, direction, sweep ? c[sweep.index]!.openTime : "x", c[event.index]!.openTime].join(":"),
    signalTime: signalCandle.openTime,
  };
}
