// Synthetic candle builders for deterministic SMC tests. SYNTHETIC DATA: used to verify rule
// logic and engine mechanics only; it says nothing about real-market performance.
export function candle(openTime, open, close, high, low, closed = true, step = 900_000) {
  return { openTime, open, high, low, close, volume: 1, closeTime: openTime + step - 1, closed };
}

/** Builds candles through waypoints; each leg has `per` candles. Turning candles get a wick so pivots are strict. */
export function path(points, per = 4, startTime = 0, step = 900_000, wick = 0.1, turnWick = 0.4) {
  const out = [];
  let t = startTime;
  for (let leg = 1; leg < points.length; leg += 1) {
    const a = points[leg - 1], b = points[leg];
    const n = Array.isArray(per) ? per[leg - 1] : per;
    for (let j = 0; j < n; j += 1) {
      const o = a + ((b - a) * j) / n;
      const c = a + ((b - a) * (j + 1)) / n;
      let high = Math.max(o, c) + wick;
      let low = Math.min(o, c) - wick;
      if (j === n - 1 && leg < points.length - 1) {
        if (b > a) high += turnWick - wick; else low -= turnWick - wick;
      }
      out.push(candle(t, o, c, high, low, true, step));
      t += step;
    }
  }
  return out;
}

export const zigzagUp = (base, legs, amp = 4) => {
  const pts = [base];
  for (let i = 0; i < legs; i += 1) { pts.push(pts.at(-1) + amp * 1.6); pts.push(pts.at(-1) - amp * 0.6); }
  return pts;
};
export const zigzagDown = (base, legs, amp = 4) => {
  const pts = [base];
  for (let i = 0; i < legs; i += 1) { pts.push(pts.at(-1) - amp * 1.6); pts.push(pts.at(-1) + amp * 0.6); }
  return pts;
};

/**
 * 15m LONG setup that follows every rule. Returns { candles, parts } where the last candle is the
 * confirmation candle. `variant` mutates one rule so tests can prove each rejection.
 */
export function longSetup(variant = "valid") {
  const down = [];
  let p = 130;
  down.push(p);
  for (let i = 0; i < 7; i += 1) { p -= 5; down.push(p); p += 2; down.push(p); }
  // down now ends on a bounce; finish at the liquidity low 100 (confirmed swing low)
  down.push(100);
  const waypoints = [...down, 106, 101.5, 104];
  const sweepLeg = variant === "breakdown" ? [97.5, 95] : [99.3, 102];
  const afterSweep = [...sweepLeg];
  const impulse = variant === "no-bos" ? [103.0] : [108];
  const pull = variant === "mitigated" ? [100.1, 106, 100.1] : [100.2];
  const pts = [...waypoints, ...afterSweep, ...impulse, ...pull];
  let candles = path(pts, 4, 0);
  const t = (i) => i * 900_000;
  const retestEnd = candles.length;
  // confirmation candle (closed, bullish, after the retest candle)
  const lastClose = candles.at(-1).close;
  if (variant === "retest-is-last") return { candles, pts };
  const conf = variant === "bearish-confirm"
    ? candle(t(retestEnd), lastClose + 0.3, lastClose - 0.1, lastClose + 0.4, lastClose - 0.3)
    : candle(t(retestEnd), lastClose - 0.1, lastClose + 0.6, lastClose + 0.7, lastClose - 0.2);
  candles = [...candles, conf];
  if (variant === "stale") {
    let c2 = candles;
    for (let i = 0; i < 5; i += 1) {
      const last = c2.at(-1);
      c2 = [...c2, candle(t(c2.length), last.close, last.close + 0.4, last.close + 0.5, last.close - 0.05)];
    }
    return { candles: c2, pts };
  }
  return { candles, pts };
}

export function htf(direction, count = 48, step = 3_600_000) {
  const pts = direction === "up" ? zigzagUp(100, Math.ceil(count / 8) + 1, 3) : zigzagDown(200, Math.ceil(count / 8) + 1, 3);
  return path(pts, 4, 0, step).slice(0, count);
}

/** Mirrors a candle series around `axis` (LONG fixture -> SHORT fixture). */
export const mirror = (candles, axis = 260) =>
  candles.map((c) => ({ ...c, open: axis - c.open, close: axis - c.close, high: axis - c.low, low: axis - c.high }));
