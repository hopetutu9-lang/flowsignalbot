// Verifies performance statistics against hand-computed values. Pure functions, no network.
import assert from "node:assert/strict";
process.env.NODE_ENV = "test";
process.env.ADMIN_PASSWORD = "Safe-Test-Password-2026!";
process.env.JWT_SECRET = "12345678901234567890123456789012";
process.env.ENCRYPTION_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const { computePerformance } = await import("../src/server/trading/analytics.ts");

const row = (id, symbol, direction, pnl, closed_at, pnl_confirmed = 1, fees = 1) =>
  ({ id, symbol, direction, pnl, fees, closed_at, pnl_confirmed });
const rows = [
  row(3, "ETHUSDT", "LONG", -30, "2026-01-03"),
  row(1, "BTCUSDT", "LONG", 100, "2026-01-01"),
  row(2, "BTCUSDT", "SHORT", -50, "2026-01-02"),
  row(4, "ETHUSDT", "LONG", 20, "2026-01-04"),
  row(5, "SOLUSDT", "LONG", -999, "2026-01-05", 0), // unconfirmed estimate: excluded
];
let ok = 0;
const check = (name, fn) => { fn(); ok += 1; console.log(`  ok  ${name}`); };

const p = computePerformance(rows, { openTrades: 2, startingEquity: 1000 });
check("only confirmed closed trades are counted; open trades only reported", () => {
  assert.equal(p.trades, 4); assert.equal(p.openTrades, 2); assert.equal(p.unconfirmedClosed, 1);
});
check("wins, losses, win rate", () => { assert.equal(p.wins, 2); assert.equal(p.losses, 2); assert.equal(p.winRate, 50); });
check("net P&L, gross profit/loss, profit factor", () => {
  assert.equal(p.netPnl, 40); assert.equal(p.grossProfit, 120); assert.equal(p.grossLoss, 80); assert.equal(p.profitFactor, 1.5);
});
check("average win / average loss / expectancy / fees", () => {
  assert.equal(p.avgWin, 60); assert.equal(p.avgLoss, -40); assert.equal(p.expectancy, 10); assert.equal(p.fees, 4);
});
check("max drawdown uses closing order, not input order", () => {
  assert.equal(p.maxDrawdown, 80);
  assert.ok(Math.abs(p.maxDrawdownPct - (80 / 1100) * 100) < 1e-9);
});
check("LONG and SHORT are separate", () => {
  assert.equal(p.byDirection.LONG.trades, 3); assert.equal(p.byDirection.LONG.netPnl, 90);
  assert.equal(p.byDirection.SHORT.trades, 1); assert.equal(p.byDirection.SHORT.netPnl, -50);
  assert.equal(p.byDirection.SHORT.winRate, 0);
});
check("per-pair statistics", () => {
  const btc = p.byPair.find((x) => x.symbol === "BTCUSDT"), eth = p.byPair.find((x) => x.symbol === "ETHUSDT");
  assert.equal(btc.netPnl, 50); assert.equal(btc.winRate, 50);
  assert.equal(eth.netPnl, -10); assert.equal(eth.profitFactor, 20 / 30);
  assert.equal(p.byPair.some((x) => x.symbol === "SOLUSDT"), false);
});
check("no losses -> profit factor is null, never Infinity/NaN", () => {
  const q = computePerformance([row(1, "BTCUSDT", "LONG", 10, "2026-01-01")]);
  assert.equal(q.profitFactor, null); assert.equal(q.maxDrawdown, 0); assert.equal(q.maxDrawdownPct, null);
});
check("empty history is all zeros", () => {
  const q = computePerformance([]);
  assert.equal(q.trades, 0); assert.equal(q.winRate, 0); assert.equal(q.netPnl, 0); assert.equal(q.profitFactor, null);
});
check("breakeven trades count as trades but neither win nor loss", () => {
  const q = computePerformance([row(1, "BTCUSDT", "LONG", 0, "2026-01-01"), row(2, "BTCUSDT", "LONG", 10, "2026-01-02")]);
  assert.equal(q.trades, 2); assert.equal(q.breakeven, 1); assert.equal(q.winRate, 50);
});
check("legacy rows (pnl_confirmed NULL) are kept", () => {
  assert.equal(computePerformance([row(1, "BTCUSDT", "LONG", 5, "2026-01-01", null)]).trades, 1);
});
console.log(`PASS: ${ok} analytics checks`);
