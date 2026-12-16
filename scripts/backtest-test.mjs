// Verifies the backtest ENGINE's mechanics. The market data here is SYNTHETIC: this proves the
// simulator is correct (fills, fees, no look-ahead), not that the strategy makes money.
import assert from "node:assert/strict";
process.env.NODE_ENV = "test";
const bt = await import("../src/server/trading/backtest.ts");
const { syntheticM15 } = await import("./lib/synthetic-market.mjs");
const { candle } = await import("./lib/smc-fixtures.mjs");

let ok = 0;
const check = async (name, fn) => { await fn(); ok += 1; console.log(`  ok  ${name}`); };
const c = (i, open, high, low, close) => candle(i * 900_000, open, close, high, low);
const opts = { breakEvenR: 1, lockR: 1.5 };

await check("LONG take profit hit", () => {
  const r = bt.simulateTrade([c(0, 100, 100.8, 99.5, 100.5), c(1, 100.5, 103, 100.2, 102.5)], 0, "LONG", 100, 99, 102, opts);
  assert.deepEqual([r.exitIndex, r.exit, r.reason], [1, 102, "TP"]);
});
await check("LONG stop loss hit", () => {
  const r = bt.simulateTrade([c(0, 100, 100.4, 98.9, 99.2)], 0, "LONG", 100, 99, 102, opts);
  assert.deepEqual([r.exitIndex, r.exit, r.reason], [0, 99, "SL"]);
});
await check("SL and TP in the same candle -> stop wins (pessimistic)", () => {
  const r = bt.simulateTrade([c(0, 100, 103, 98, 101)], 0, "LONG", 100, 99, 102, opts);
  assert.equal(r.reason, "SL");
});
await check("SHORT mirrors LONG", () => {
  assert.equal(bt.simulateTrade([c(0, 100, 100.5, 97.9, 98)], 0, "SHORT", 100, 101, 98, opts).reason, "TP");
  assert.equal(bt.simulateTrade([c(0, 100, 101.1, 99.8, 101)], 0, "SHORT", 100, 101, 98, opts).reason, "SL");
});
await check("break even at 1R: stop moves to entry only AFTER the triggering candle", () => {
  // candle0 reaches +1R (101) and also dips back to entry: must NOT be stopped in the same candle.
  const same = bt.simulateTrade([c(0, 100, 101, 99.95, 100.5), c(1, 100.5, 100.6, 100.4, 100.5)], 0, "LONG", 100, 99, 103, opts);
  assert.equal(same.reason, "END");
  const next = bt.simulateTrade([c(0, 100, 101, 99.95, 100.5), c(1, 100.5, 100.6, 99.9, 100)], 0, "LONG", 100, 99, 103, opts);
  assert.deepEqual([next.exitIndex, next.exit, next.reason], [1, 100, "BE"]);
});
await check("TP2 lock at 1.5R: stop moves to entry + 1R", () => {
  const r = bt.simulateTrade([c(0, 100, 101.6, 100, 101.5), c(1, 101.5, 101.6, 100.9, 101)], 0, "LONG", 100, 99, 105, opts);
  assert.deepEqual([r.exitIndex, r.exit, r.reason], [1, 101, "LOCK"]);
});
await check("gap through the stop fills at the (worse) open", () => {
  const r = bt.simulateTrade([c(0, 100, 100.5, 99.5, 100), c(1, 98, 98.5, 97, 97.5)], 0, "LONG", 100, 99, 105, opts);
  assert.equal(r.exit, 98);
});
await check("aggregate builds UTC-aligned closed candles and drops partial buckets", () => {
  const m15 = syntheticM15(20, 3);
  const h1 = bt.aggregate(m15, 3_600_000);
  assert.equal(h1.length, 5);
  assert.equal(h1[0].open, m15[0].open); assert.equal(h1[0].close, m15[3].close);
  assert.equal(h1[0].high, Math.max(...m15.slice(0, 4).map((x) => x.high)));
  assert.equal(h1[0].openTime % 3_600_000, 0);
  assert.equal(bt.aggregate(m15.slice(0, 7), 3_600_000).length, 1);
});

const data = syntheticM15(12000, 7);
const full = bt.runBacktest("SYNTHETIC", data, { inSampleFraction: 0.7 });
console.log(`  (synthetic run: ${full.trades.length} trades, skipped ${JSON.stringify(full.skipped)})`);

await check("every trade respects fees, slippage, sizing and side invariants", () => {
  const fee = bt.DEFAULT_BACKTEST.takerFeePct / 100;
  for (const t of full.trades) {
    assert.ok(Math.abs(t.pnl - (t.gross - t.fees)) < 1e-9);
    assert.ok(Math.abs(t.fees - fee * (t.entry + t.exit) * t.quantity) < 1e-9);
    if (t.direction === "LONG") assert.ok(t.stop < t.entry && t.takeProfit > t.entry);
    else assert.ok(t.stop > t.entry && t.takeProfit < t.entry);
    assert.ok(Math.abs(t.takeProfit - t.entry) / Math.abs(t.entry - t.stop) > 1.999);
    assert.ok(t.exitTime >= t.entryTime);
  }
});
await check("trades never overlap and setups are never reused", () => {
  const sorted = [...full.trades].sort((a, b) => a.entryTime - b.entryTime);
  for (let i = 1; i < sorted.length; i += 1) assert.ok(sorted[i].entryTime >= sorted[i - 1].exitTime - 900_000);
  assert.equal(new Set(full.trades.map((t) => t.setupKey)).size, full.trades.length);
});
await check("deterministic: same data -> identical trades", () => {
  assert.deepEqual(bt.runBacktest("SYNTHETIC", data).trades, full.trades);
});
await check("NO LOOK-AHEAD: truncating the future never changes earlier closed trades", () => {
  const cut = 9000;
  const part = bt.runBacktest("SYNTHETIC", data.slice(0, cut), { inSampleFraction: 0.7 });
  const limit = data[cut - 1].closeTime;
  const early = (r) => r.trades.filter((t) => t.exitTime < limit && t.exitReason !== "END")
    .map(({ sample, ...rest }) => rest);
  assert.deepEqual(early(part), early(full));
  assert.ok(early(full).length > 0, "needs at least one early trade to be meaningful");
});
await check("report: in-sample / out-of-sample partition the trades; honest notes", () => {
  const rep = bt.buildReport(full.trades, 1000);
  assert.equal(rep.inSample.trades + rep.outOfSample.trades, rep.total.trades);
  assert.equal(rep.byRegime.trending.trades + rep.byRegime.ranging.trades + rep.byRegime.volatile.trades, rep.total.trades);
  assert.equal(Object.values(rep.exits).reduce((a, b) => a + b, 0), rep.total.trades);
  assert.equal(rep.meetsTradeTarget, rep.total.trades >= 200);
  if (!rep.meetsTradeTarget) assert.ok(rep.notes.some((n) => /below the 200-trade target/.test(n)));
  assert.ok(rep.notes.some((n) => /profit guarantee/.test(n)));
  const net = full.trades.reduce((a, t) => a + t.pnl, 0);
  assert.ok(Math.abs(rep.total.netPnl - net) < 1e-6);
  assert.ok(Math.abs(full.endingEquity - (1000 + net)) < 1e-6);
});
console.log(`PASS: ${ok} backtest checks (synthetic data: mechanics only, not market performance)`);
