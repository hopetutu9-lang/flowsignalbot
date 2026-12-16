// SYNTHETIC price generator (seeded random walk with trend / range / volatile regimes).
// Used ONLY to exercise the backtest engine's mechanics. Results from it say NOTHING about real markets.
export function rng(seed) {
  let s = seed >>> 0;
  return () => { s = (s + 0x6d2b79f5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
export function syntheticM15(count, seed = 1, start = Date.UTC(2024, 0, 1), base = 100) {
  const rand = rng(seed);
  const gauss = () => { let u = 0; for (let i = 0; i < 6; i += 1) u += rand(); return (u - 3) * 1.4142; };
  const regimes = [{ drift: 0.0004, vol: 0.0025 }, { drift: 0, vol: 0.0015 }, { drift: -0.0004, vol: 0.0025 }, { drift: 0, vol: 0.006 }];
  const out = [];
  let price = base, regime = regimes[0], left = 0;
  for (let i = 0; i < count; i += 1) {
    if (left <= 0) { regime = regimes[Math.floor(rand() * regimes.length)]; left = 300 + Math.floor(rand() * 900); }
    left -= 1;
    const open = price;
    const close = open * (1 + regime.drift + regime.vol * gauss());
    const high = Math.max(open, close) * (1 + Math.abs(gauss()) * regime.vol * 0.5);
    const low = Math.min(open, close) * (1 - Math.abs(gauss()) * regime.vol * 0.5);
    const openTime = start + i * 900_000;
    out.push({ openTime, open, high, low, close, volume: 1, closeTime: openTime + 899_999, closed: true });
    price = close;
  }
  return out;
}
