import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { candle, htf, longSetup, mirror, path as candlePath } from "./lib/smc-fixtures.mjs";

process.env.NODE_ENV = "test";
process.env.ADMIN_PASSWORD = "Safe-Test-Password-2026!";
process.env.JWT_SECRET = "12345678901234567890123456789012";
process.env.ENCRYPTION_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const databaseDir = await mkdtemp(path.join(os.tmpdir(), "binance-smc-strategy-test-"));
process.env.DATA_DIR = databaseDir;

const [{ analyzeSmcCandles, saveSignal }, { structure, swings, findSweep }, { closeDatabase, initializeDatabase, run }] =
  await Promise.all([
    import("../src/server/trading/strategy.ts"),
    import("../src/server/trading/smc.ts"),
    import("../src/server/trading/database.ts"),
  ]);
await initializeDatabase();

let passed = 0;
const check = (name, fn) => { fn(); passed += 1; console.log(`  ok  ${name}`); };
const up4 = htf("up"), up1 = htf("up", 48);
const down4 = mirror(htf("up")), down1 = mirror(htf("up", 48));
const bear4 = htf("down"), bear1 = htf("down", 48);
const long = longSetup().candles;
const short = mirror(long);
const analyze = (h4, h1, m15, extra = {}) => analyzeSmcCandles("BTCUSDT", h4, h1, m15, extra);

// ---- A. 4H direction ------------------------------------------------------------------
check("4H structure: HH+HL is bullish, LH+LL is bearish, mixed/flat is neutral", () => {
  assert.equal(structure(up4).trend, "bullish");
  assert.equal(structure(bear4).trend, "bearish");
  const flat = Array.from({ length: 50 }, (_, i) => candle(i, 100, 100, 101, 99));
  assert.equal(structure(flat).trend, "neutral");
});
check("unclear 4H direction is rejected (no fallback to candle colour)", () => {
  const flat = Array.from({ length: 50 }, (_, i) => candle(i, 100, 100, 101, 99, true, 14_400_000));
  const r = analyze(flat, up1, long);
  assert.equal(r.status, "rejected");
  assert.ok(r.reasons.some((x) => x.includes("unclear")));
});

// ---- complete valid setups ---------------------------------------------------------
check("valid LONG passes every stage and is an accepted, protective-side setup", () => {
  const r = analyze(up4, up1, long);
  assert.equal(r.status, "accepted", r.reasons.join(" | "));
  assert.equal(r.direction, "LONG");
  for (const word of ["sell-side liquidity sweep", "BOS", "order block", "4H market structure", "1H structure"]) {
    assert.ok(r.confirmations.join(" ").toLowerCase().includes(word.toLowerCase()) || r.confirmations.join(" ").includes(word.replace("BOS", "CHoCH")), `missing ${word}`);
  }
  assert.ok(r.stopLoss < r.entry && r.takeProfit > r.entry);
  assert.equal(Number(((r.takeProfit - r.entry) / (r.entry - r.stopLoss)).toFixed(6)), 2);
  assert.ok(r.setupKey && r.signalTime !== undefined);
  assert.equal("confidence" in r, false);
});
check("valid SHORT (mirror) passes with buy-side sweep", () => {
  const r = analyze(bear4, bear1, short, { directionTimeframe: "6h", confirmationTimeframe: "2h", setupTimeframe: "30m" });
  assert.equal(r.status, "accepted", r.reasons.join(" | "));
  assert.equal(r.direction, "SHORT");
  assert.equal(r.timeframe, "6H / 2H / 30M");
  assert.ok(r.confirmations.some((x) => x.includes("buy-side")));
  assert.ok(r.stopLoss > r.entry && r.takeProfit < r.entry);
});

// ---- B. 1H confirmation ---------------------------------------------------------------
check("1H contradicting 4H rejects LONG and SHORT", () => {
  const a = analyze(up4, bear1, long);
  assert.equal(a.status, "rejected");
  assert.ok(a.reasons.some((x) => x.includes("contradicts")));
  const b = analyze(bear4, up1, short);
  assert.equal(b.status, "rejected");
  assert.ok(b.reasons.some((x) => x.includes("contradicts")));
});
check("1H confirmation is mandatory (missing data rejects)", () => {
  const r = analyze(up4, [], long);
  assert.equal(r.status, "rejected");
  assert.ok(r.reasons.some((x) => x.includes("mandatory")));
});

// ---- C. liquidity sweep --------------------------------------------------------------
check("a break below the low that never closes back is NOT a sweep", () => {
  const r = analyze(up4, up1, longSetup("breakdown").candles);
  assert.equal(r.status, "rejected");
});
check("the same swept level cannot produce a second sweep (first breach only)", () => {
  const first = findSweep(long, "LONG");
  const t = long.at(-1).openTime;
  const again = [...long, candle(t + 900_000, 101, 101.3, 101.5, first.level - 0.5), candle(t + 1_800_000, 101.3, 101.6, 101.8, 101)];
  const second = findSweep(again, "LONG");
  assert.equal(second.index, first.index);
  assert.equal(second.breachIndex, first.breachIndex);
});

// ---- D. BOS / CHoCH sequence -----------------------------------------------------------
check("no BOS/CHoCH after the sweep rejects", () => {
  const r = analyze(up4, up1, longSetup("no-bos").candles);
  assert.equal(r.status, "rejected");
});

// ---- E/F. order block, mitigation, retest, confirmation ----------------------------------------
check("confirmation candle must close AFTER the retest candle (retest candle itself is not enough)", () => {
  const r = analyze(up4, up1, long.slice(0, -1));
  assert.equal(r.status, "rejected");
  assert.ok(r.reasons.some((x) => x.includes("waiting for the confirmation") || x.includes("has not returned")), r.reasons.join(" | "));
});
check("bearish confirmation candle for a LONG is rejected", () => {
  const r = analyze(up4, up1, longSetup("bearish-confirm").candles);
  assert.equal(r.status, "rejected");
});
check("stale entry (block retested several candles ago) is rejected", () => {
  const r = analyze(up4, up1, longSetup("stale").candles);
  assert.equal(r.status, "rejected");
  assert.ok(r.reasons.some((x) => x.includes("mitigated or the entry is stale")));
});
check("already-mitigated block (second visit) is rejected", () => {
  const r = analyze(up4, up1, longSetup("mitigated").candles);
  assert.equal(r.status, "rejected");
});
check("a close through the order block invalidates it", () => {
  const broken = long.slice(0, -1);
  const last = broken.at(-1);
  const crash = candle(last.openTime + 900_000, last.close, 97, last.close, 96.5);
  const conf = candle(crash.openTime + 900_000, 97, 98, 98.2, 96.9);
  const r = analyze(up4, up1, [...broken, crash, conf]);
  assert.equal(r.status, "rejected");
});
check("entry after price already ran away from the closed-candle entry is rejected", () => {
  const ok = analyze(up4, up1, long);
  const risk = ok.entry - ok.stopLoss;
  const chase = analyze(up4, up1, long, { livePrice: ok.entry + risk * 1.5 });
  assert.equal(chase.status, "rejected");
  assert.ok(chase.reasons.some((x) => x.includes("chase")));
  assert.equal(analyze(up4, up1, long, { livePrice: ok.entry + risk * 0.1 }).status, "accepted");
});
check("excessive stop distance is rejected", () => {
  const r = analyze(up4, up1, long, { maxRiskPct: 0.5 });
  assert.equal(r.status, "rejected");
  assert.ok(r.reasons.some((x) => x.includes("excessive")));
});

// ---- no repainting / look-ahead --------------------------------------------------------
check("an unclosed (live) candle and any future candle never change a decision", () => {
  const base = analyze(up4, up1, long);
  const live = candle(long.at(-1).openTime + 900_000, 100.8, 90, 101, 89, false);
  const withLive = analyze(up4, up1, [...long, live]);
  assert.equal(withLive.status, base.status);
  assert.equal(withLive.entry, base.entry);
  assert.equal(withLive.stopLoss, base.stopLoss);
  assert.equal(withLive.setupKey, base.setupKey);
});
check("decisions on a prefix are identical whether or not later candles exist", () => {
  const extended = [...long, ...candlePath([100.8, 110, 104], 4, long.at(-1).openTime + 900_000)];
  for (let n = 70; n <= long.length; n += 1) {
    const a = analyze(up4, up1, long.slice(0, n));
    const b = analyze(up4, up1, extended.slice(0, n));
    assert.deepEqual([a.status, a.entry, a.stopLoss, a.setupKey], [b.status, b.entry, b.stopLoss, b.setupKey]);
  }
});

// ---- toggles that used to be ignored ---------------------------------------------------------
check("structureFilter=false drops only the HTF requirement and finds either direction", () => {
  assert.equal(analyze([], [], long, { structureFilter: false }).direction, "LONG");
  const r = analyze([], [], short, { structureFilter: false });
  assert.equal(r.status, "accepted", r.reasons.join(" | "));
  assert.equal(r.direction, "SHORT");
  assert.equal(analyze([], [], long).status, "rejected");
});

// ---- persistence and duplicate suppression -----------------------------------------------------
check("the same setup is stored once, even after the trade closed", () => {
  const ok = analyze(up4, up1, long);
  const first = saveSignal("BTCUSDT", ok);
  assert.ok(first);
  assert.equal(saveSignal("BTCUSDT", { ...ok, entry: ok.entry + 0.3 }), null);
  run("UPDATE signals SET status = 'closed' WHERE id = ?", [first.id]);
  assert.equal(saveSignal("BTCUSDT", ok), null, "a closed setup must not re-fire");
});

closeDatabase();
await rm(databaseDir, { recursive: true, force: true });
console.log(`PASS: ${passed} strategy checks`);
