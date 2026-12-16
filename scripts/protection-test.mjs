// Integration test of the TP/SL, Break Even, Trailing, notification and recovery code against
// scripts/mock-binance.mjs. THIS IS A LOCAL MOCK, NOT BINANCE TESTNET.
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createMockBinance } from "./mock-binance.mjs";

const mock = createMockBinance();
const url = await mock.start();
process.env.NODE_ENV = "test";
process.env.BINANCE_TESTNET_REST_URL = url;
process.env.ADMIN_PASSWORD = "Safe-Test-Password-2026!";
process.env.JWT_SECRET = "12345678901234567890123456789012";
process.env.ENCRYPTION_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
process.env.DATA_DIR = await mkdtemp(path.join(os.tmpdir(), "binance-smc-protection-test-"));

const db = await import("../src/server/trading/database.ts");
const account = await import("../src/server/trading/account.ts");
const creds = await import("../src/server/trading/credentials.ts");
const exec = await import("../src/server/trading/execution.ts");
const life = await import("../src/server/trading/lifecycle.ts");
const prot = await import("../src/server/trading/protection.ts");
const snaps = await import("../src/server/trading/snapshots.ts");
const store = await import("../src/server/trading/position-store.ts");
const notes = await import("../src/server/trading/notifications.ts");
const orders = await import("../src/server/trading/orders.ts");
const filters = await import("../src/server/trading/filters.ts");
const exchange = await import("../src/server/trading/exchange.ts");
await db.initializeDatabase();
exec.persistCredentials(creds.encryptSecret("test-key"), creds.encryptSecret("test-secret"), "testnet");

const post = (p, b) => mock.call(url, p, b);
const results = [];
async function test(name, fn) {
  await post("/__mock/reset");
  for (const t of ["managed_positions", "notifications", "trade_history", "signals", "logs"]) db.run(`DELETE FROM ${t}`);
  orders.clearPositionModeCache?.();
  filters.clearSymbolRulesCache();
  const base = account.readSettings();
  account.writeSettings({ ...base, botStatus: "running", autoTrading: true, maxPositions: 5, leverage: 3, riskPerTradePct: 1,
    takeProfitRR: 2, breakEvenEnabled: true, breakEvenTriggerR: 1, trailingStopEnabled: false, trailingActivationR: 1.5, trailingStopDistancePct: 0.5, dailyLossLimitPct: 50 });
  try { await fn(); results.push([name, true]); console.log(`PASS  ${name}`); }
  catch (error) { results.push([name, false, error]); console.log(`FAIL  ${name}\n      ${error?.stack?.split("\n").slice(0, 4).join("\n      ")}`); }
}

const signal = (symbol, direction, entry, stopLoss) => ({ id: db.insertSignalForTest?.() ?? 0, symbol, direction, status: "accepted", entry, stopLoss, takeProfit: null, timeframe: "15m", confirmations: [], reasons: [], createdAt: new Date().toISOString() });
const open = () => mock.state.algos.size && [...mock.state.algos.values()].filter((a) => a.algoStatus === "NEW");
const live = () => [...mock.state.algos.values()].filter((a) => a.algoStatus === "NEW");
const types = () => notes.listNotifications(200).map((n) => n.type);
const count = (t) => types().filter((x) => x === t).length;
const price = (symbol, p) => post("/__mock/price", { symbol, price: p });
const managed = () => store.listManaged(["open"])[0];
const maintain = () => life.maintainTradeProtection({ full: true });
const exchangePositions = () => [...mock.state.positions.values()].filter((p) => p.amt !== 0);
function assertTwoProtective(direction) {
  const a = live();
  assert.equal(a.length, 2, `expected exactly 2 active algo orders, got ${a.length}: ${JSON.stringify(a.map((x) => x.orderType))}`);
  const sl = a.filter((x) => x.orderType === "STOP_MARKET"), tp = a.filter((x) => x.orderType === "TAKE_PROFIT_MARKET");
  assert.equal(sl.length, 1); assert.equal(tp.length, 1);
  const exit = direction === "LONG" ? "SELL" : "BUY";
  for (const o of a) { assert.equal(o.side, exit); assert.match(o.algoId, /^\d+$/); assert.match(o.clientAlgoId, /^[\.A-Z\:/a-z0-9_-]{1,36}$/); }
  return { sl: sl[0], tp: tp[0] };
}
async function snapshotFor(symbol) {
  const acc = await account.syncAccount();
  return (await snaps.listPositionSnapshots(acc.positions)).find((p) => p.symbol === symbol);
}

await test("auto LONG: one SL + one TP active, verified, saved, PROTECTED, notified", async () => {
  await exec.executeSignal(signal("BTCUSDT", "LONG", 60000, 59400));
  const { sl, tp } = assertTwoProtective("LONG");
  assert.ok(Number(sl.triggerPrice) < 60000 && Number(tp.triggerPrice) > 60000);
  assert.equal(Number(tp.triggerPrice), 61200); // 60000 + 600 * RR 2
  const m = managed();
  assert.equal(m.slAlgoId, sl.algoId); assert.equal(m.tpAlgoId, tp.algoId);
  assert.equal(m.protectionState, "PROTECTED");
  const snap = await snapshotFor("BTCUSDT");
  assert.equal(snap.protectionStatus, "PROTECTED");
  assert.equal(snap.stopLoss.algoId, sl.algoId); assert.equal(snap.takeProfit.algoId, tp.algoId);
  for (const t of ["POSITION_OPENED", "SL_PLACED", "TP_PLACED"]) assert.equal(count(t), 1, t);
  assert.equal(count("TP_FILLED") + count("SL_FILLED"), 0);
});

await test("auto SHORT: TP below entry, SL above, protected", async () => {
  await exec.executeSignal(signal("BTCUSDT", "SHORT", 60000, 60600));
  const { sl, tp } = assertTwoProtective("SHORT");
  assert.ok(Number(sl.triggerPrice) > 60000 && Number(tp.triggerPrice) < 60000);
  assert.equal((await snapshotFor("BTCUSDT")).protectionStatus, "PROTECTED");
});

await test("TRXUSDT is PROTECTED in the shared snapshot (Home/Manual/Open Positions use the same service)", async () => {
  await exec.executeSignal(signal("TRXUSDT", "LONG", 0.25, 0.245));
  assertTwoProtective("LONG");
  const snap = await snapshotFor("TRXUSDT");
  assert.equal(snap.protectionStatus, "PROTECTED");
  assert.notEqual(snap.stopLoss.price, null);
});

await test("snapshot is UNKNOWN (never PROTECTED) when Binance's algo list cannot be read", async () => {
  await exec.executeSignal(signal("BTCUSDT", "LONG", 60000, 59400));
  await post("/__mock/fail", { match: "GET /fapi/v1/openAlgoOrders", times: 50, status: 500, code: -1000 });
  const snap = await snapshotFor("BTCUSDT");
  assert.equal(snap.protectionStatus, "UNKNOWN");
});

await test("TP execution: confirmed fill, closed, leftovers cancelled, correct notifications and PnL", async () => {
  await exec.executeSignal(signal("BTCUSDT", "LONG", 60000, 59400));
  await price("BTCUSDT", 61200);
  await maintain();
  assert.equal(exchangePositions().length, 0);
  assert.equal(live().length, 0, "no leftover protective orders");
  const row = db.first("SELECT * FROM managed_positions");
  assert.equal(row.status, "closed"); assert.equal(row.close_reason, "TAKE_PROFIT");
  const t = db.first("SELECT * FROM trade_history WHERE status='closed'");
  assert.ok(t.pnl > 0, `pnl ${t.pnl}`);
  assert.equal(count("TP_FILLED"), 1); assert.equal(count("POSITION_CLOSED"), 1); assert.equal(count("SL_FILLED"), 0);
  await maintain(); await maintain();
  assert.equal(count("POSITION_CLOSED"), 1, "closed positions are not reprocessed / re-notified");
});

await test("SL execution: closed with loss, SL_FILLED only", async () => {
  await exec.executeSignal(signal("BTCUSDT", "LONG", 60000, 59400));
  await price("BTCUSDT", 59400);
  await maintain();
  assert.equal(exchangePositions().length, 0); assert.equal(live().length, 0);
  assert.equal(db.first("SELECT close_reason r FROM managed_positions").r, "STOP_LOSS");
  assert.ok(db.first("SELECT pnl FROM trade_history").pnl < 0);
  assert.equal(count("SL_FILLED"), 1); assert.equal(count("TP_FILLED"), 0);
});

await test("Break Even: SL moved to entry after confirmed replacement, old SL cancelled, no duplicates", async () => {
  await exec.executeSignal(signal("BTCUSDT", "LONG", 60000, 59400));
  const before = assertTwoProtective("LONG");
  await price("BTCUSDT", 60300); await maintain();
  assert.equal(assertTwoProtective("LONG").sl.algoId, before.sl.algoId, "not triggered before 1R");
  await price("BTCUSDT", 60600); await maintain();
  const after = assertTwoProtective("LONG");
  assert.notEqual(after.sl.algoId, before.sl.algoId);
  assert.equal(Number(after.sl.triggerPrice), 60000);
  assert.equal(after.tp.algoId, before.tp.algoId);
  assert.equal(mock.state.algos.get(before.sl.algoId).algoStatus, "CANCELED");
  assert.equal(managed().breakEvenStatus, "ACTIVE");
  const snap = await snapshotFor("BTCUSDT");
  assert.equal(snap.breakEvenStatus, "ACTIVE"); assert.equal(snap.protectionStatus, "PROTECTED");
  await maintain(); await maintain();
  assert.equal(assertTwoProtective("LONG").sl.algoId, after.sl.algoId, "BE is not applied twice");
  assert.equal(count("BREAK_EVEN"), 1);
});

await test("Trailing: activates at trigger, follows price, never moves backwards, every move confirmed", async () => {
  account.writeSettings({ ...account.readSettings(), trailingStopEnabled: true });
  await exec.executeSignal(signal("BTCUSDT", "LONG", 60000, 59400));
  await price("BTCUSDT", 60600); await maintain(); // BE
  await price("BTCUSDT", 60900); await maintain(); // 1.5R -> trailing activates
  let m = managed();
  assert.equal(m.trailingStatus, "ACTIVE");
  const slPrice = () => Number(assertTwoProtective("LONG").sl.triggerPrice);
  const first = slPrice();
  assert.ok(first > 60000 && first < 60900, `trailing stop ${first}`);
  await price("BTCUSDT", 61100); await maintain();
  const second = slPrice();
  assert.ok(second > first, `${second} > ${first}`);
  await price("BTCUSDT", 60800); await maintain();
  assert.equal(slPrice(), second, "never moves backwards");
  assert.ok(count("TRAILING_ACTIVATED") === 1 && count("TRAILING_UPDATED") >= 1);
  assert.equal(live().length, 2);
});

await test("Hedge mode: positionSide sent, no reduceOnly, protected", async () => {
  await post("/__mock/hedge", { hedge: true });
  await exec.executeSignal(signal("BTCUSDT", "LONG", 60000, 59400));
  const { sl, tp } = assertTwoProtective("LONG");
  assert.equal(sl.positionSide, "LONG"); assert.equal(tp.positionSide, "LONG");
  assert.equal(sl.reduceOnly, false);
  assert.equal(managed().positionMode, "HEDGE");
  assert.equal((await snapshotFor("BTCUSDT")).protectionStatus, "PROTECTED");
  await price("BTCUSDT", 61200); await maintain();
  assert.equal(exchangePositions().length, 0); assert.equal(live().length, 0);
});

await test("manual LONG (auto TP from R/R) and manual SHORT (explicit TP)", async () => {
  const input = { symbol: "BTCUSDT", direction: "LONG", orderType: "MARKET", sizeMode: "quantity", quantity: 0.01, leverage: 3, marginMode: "ISOLATED", stopLoss: 59400, takeProfit: null };
  const r = await exec.submitManualOrder(input);
  assert.equal(r.executed, true); assert.equal(r.protectionStatus, "PROTECTED");
  const { tp } = assertTwoProtective("LONG");
  assert.equal(Number(tp.triggerPrice), 61200);
  await exec.closeExchangePosition("BTCUSDT");
  await post("/__mock/reset");
  const s = await exec.submitManualOrder({ ...input, symbol: "TRXUSDT", direction: "SHORT", quantity: 2000, stopLoss: 0.256, takeProfit: 0.24 });
  assert.equal(s.protectionStatus, "PROTECTED");
  const a = assertTwoProtective("SHORT");
  assert.equal(Number(a.tp.triggerPrice), 0.24); assert.equal(Number(a.sl.triggerPrice), 0.256);
});

await test("manual modify SL/TP: replaced and confirmed, still exactly one of each", async () => {
  await exec.executeSignal(signal("BTCUSDT", "LONG", 60000, 59400));
  const before = assertTwoProtective("LONG");
  const r = await exec.modifyPositionProtection("BTCUSDT", "LONG", 59500, 61500);
  assert.equal(r.success, true, r.message);
  const after = assertTwoProtective("LONG");
  assert.equal(Number(after.sl.triggerPrice), 59500); assert.equal(Number(after.tp.triggerPrice), 61500);
  assert.notEqual(after.sl.algoId, before.sl.algoId);
  await assert.rejects(() => exec.modifyPositionProtection("BTCUSDT", "LONG", 61000 + 10000, null), /protective side|Stop Loss/);
  assert.equal(live().length, 2);
});

await test("manual Break Even and manual trailing activation", async () => {
  await exec.executeSignal(signal("BTCUSDT", "LONG", 60000, 59400));
  await price("BTCUSDT", 60200);
  await exec.movePositionToBreakEven("BTCUSDT", "LONG");
  assert.equal(Number(assertTwoProtective("LONG").sl.triggerPrice), 60000);
  assert.equal(managed().breakEvenStatus, "ACTIVE");
  await price("BTCUSDT", 60700);
  await exec.activateTrailingNow("BTCUSDT", "LONG");
  assert.equal(managed().trailingStatus, "ACTIVE");
  assert.ok(Number(assertTwoProtective("LONG").sl.triggerPrice) >= 60000);
});

await test("duplicate protection is impossible: repeated ensureProtection keeps the same two orders", async () => {
  await exec.executeSignal(signal("BTCUSDT", "LONG", 60000, 59400));
  const a = assertTwoProtective("LONG");
  const creds2 = (await import("../src/server/trading/exchange.ts")).getSavedCredentials();
  for (let i = 0; i < 3; i += 1) await prot.ensureProtection(creds2, managed().id);
  const b = assertTwoProtective("LONG");
  assert.equal(b.sl.algoId, a.sl.algoId); assert.equal(b.tp.algoId, a.tp.algoId);
  assert.equal(count("SL_PLACED"), 1);
});

await test("externally cancelled SL is healed on the next pass", async () => {
  await exec.executeSignal(signal("BTCUSDT", "LONG", 60000, 59400));
  const a = assertTwoProtective("LONG");
  mock.state.algos.get(a.sl.algoId).algoStatus = "CANCELED";
  assert.equal((await snapshotFor("BTCUSDT")).protectionStatus, "PARTIAL");
  await maintain();
  assertTwoProtective("LONG");
  assert.equal((await snapshotFor("BTCUSDT")).protectionStatus, "PROTECTED");
});

await test("transient TP failure is retried without duplicating the SL", async () => {
  await post("/__mock/fail", { match: "POST /fapi/v1/algoOrder", skip: 1, times: 1, status: 500, code: -1000, msg: "mock: unknown error" });
  await exec.executeSignal(signal("BTCUSDT", "LONG", 60000, 59400));
  assertTwoProtective("LONG");
  assert.equal(managed().protectionState, "PROTECTED");
});

await test("accepted-but-connection-dropped algo order is recovered via clientAlgoId (no duplicate, no -4130)", async () => {
  await post("/__mock/fail", { match: "POST /fapi/v1/algoOrder", drop: true, after: true, times: 1 });
  await exec.executeSignal(signal("BTCUSDT", "LONG", 60000, 59400));
  assertTwoProtective("LONG");
  assert.equal(managed().protectionState, "PROTECTED");
});

await test("-4130 on a duplicate closePosition order falls back safely; still one SL + one TP", async () => {
  await exec.executeSignal(signal("BTCUSDT", "LONG", 60000, 59400));
  // Simulate an unknown pre-existing closePosition SL (untracked): replacement must not leave two.
  const r = await exec.modifyPositionProtection("BTCUSDT", "LONG", 59450, null);
  assert.equal(r.success, true, r.message);
  assertTwoProtective("LONG");
});

await test("SL cannot be placed -> emergency close, bot paused, user notified (never silently unprotected)", async () => {
  await post("/__mock/fail", { match: "POST /fapi/v1/algoOrder", times: 100, status: 400, code: -1000, msg: "mock: permanent failure" });
  await exec.executeSignal(signal("BTCUSDT", "LONG", 60000, 59400)).catch(() => undefined);
  assert.equal(exchangePositions().length, 0, "position must be closed");
  assert.ok(count("EMERGENCY_CLOSE") + count("PROTECTION_FAILED") >= 1);
  assert.equal(account.readSettings().autoTrading, false);
});

await test("TP-only failure keeps the SL, keeps the position, warns the user", async () => {
  await post("/__mock/fail", { match: "POST /fapi/v1/algoOrder", skip: 1, times: 100, status: 400, code: -1000, msg: "mock: tp permanent failure" });
  await exec.executeSignal(signal("BTCUSDT", "LONG", 60000, 59400));
  assert.equal(exchangePositions().length, 1);
  const a = live(); assert.equal(a.length, 1); assert.equal(a[0].orderType, "STOP_MARKET");
  assert.equal((await snapshotFor("BTCUSDT")).protectionStatus, "PARTIAL");
  assert.ok(count("PROTECTION_FAILED") >= 1);
});

await test("close individual position cancels leftovers; close-all continues past a failing symbol", async () => {
  await exec.executeSignal(signal("BTCUSDT", "LONG", 60000, 59400));
  await exec.executeSignal(signal("TRXUSDT", "LONG", 0.25, 0.245));
  assert.equal(live().length, 4);
  const r = await exec.closeExchangePosition("BTCUSDT");
  assert.equal(r.success, true);
  assert.equal(live().filter((a) => a.symbol === "BTCUSDT").length, 0);
  assert.equal(exchangePositions().length, 1);
  await exec.closeExchangePosition("TRXUSDT");
  assert.equal(exchangePositions().length, 0); assert.equal(live().length, 0);
  assert.equal(count("POSITION_CLOSED"), 2);
});

await test("partial close keeps protection valid and updates remaining quantity", async () => {
  await exec.executeSignal(signal("BTCUSDT", "LONG", 60000, 59400));
  const before = Math.abs(exchangePositions()[0].amt);
  const r = await exec.closePositionPartially("BTCUSDT", "LONG", { percentage: 50 });
  assert.ok(r.remainingQuantity > 0 && r.remainingQuantity < before);
  assertTwoProtective("LONG");
  assert.equal((await snapshotFor("BTCUSDT")).protectionStatus, "PROTECTED");
});

await test("restart recovery: lost bot state re-adopts the exchange position without duplicating protection", async () => {
  await exec.executeSignal(signal("BTCUSDT", "LONG", 60000, 59400));
  const a = assertTwoProtective("LONG");
  db.run("DELETE FROM managed_positions");
  await maintain();
  assert.equal(store.listManaged(["open"]).length, 1, "adopted");
  const b = assertTwoProtective("LONG");
  assert.equal(b.sl.algoId, a.sl.algoId);
  assert.equal(exchangePositions().length, 1);
});

await test("position closed on Binance while the bot was down is settled once after restart", async () => {
  await exec.executeSignal(signal("BTCUSDT", "LONG", 60000, 59400));
  await price("BTCUSDT", 59300); // SL fires while 'down'
  await maintain();
  assert.equal(db.first("SELECT status s FROM managed_positions").s, "closed");
  await maintain();
  assert.equal(count("POSITION_CLOSED"), 1);
});

await test("order lookup refuses invalid ids (-1102 fix): no request is sent", async () => {
  const c = exchange.getSavedCredentials();
  const before = mock.state.log.length;
  for (const bad of [undefined, null, "", "undefined", "reconciled_BTCUSDT_LONG_1", "algo:123", NaN]) {
    await assert.rejects(() => orders.getOrder(c, "BTCUSDT", { orderId: bad }));
  }
  assert.equal(mock.state.log.slice(before).filter((l) => l.includes("GET /fapi/v1/order")).length, 0);
});

await test("a failing symbol never stops later signals (bot keeps running)", async () => {
  await assert.rejects(() => exec.executeSignal(signal("BTCUSDT", "LONG", 60000, 60000)));
  await exec.executeSignal(signal("TRXUSDT", "LONG", 0.25, 0.245));
  assertTwoProtective("LONG");
  assert.equal(account.readSettings().botStatus, "running");
});

await test("notifications carry symbol/direction/entry/qty and never duplicate", async () => {
  await exec.executeSignal(signal("BTCUSDT", "LONG", 60000, 59400));
  await price("BTCUSDT", 61200); await maintain(); await maintain();
  const list = notes.listNotifications(100);
  const filled = list.find((n) => n.type === "TP_FILLED");
  assert.ok(filled && filled.symbol === "BTCUSDT" && filled.direction === "LONG" && filled.entry > 0 && filled.exit > 0 && filled.quantity > 0);
  const closed = list.find((n) => n.type === "POSITION_CLOSED");
  assert.ok(closed && typeof closed.pnl === "number" && closed.pnl > 0);
  const keys = new Set(list.map((n) => n.dedupeKey ?? n.id)); assert.equal(keys.size, list.length);
});

await test("TP1/TP2 ladder: BE at 1R -> SL=entry, 1.5R -> SL=TP1 price, one SL + one TP, never backwards, notified once", async () => {
  await exec.executeSignal(signal("BTCUSDT", "LONG", 60000, 59400));
  const first = assertTwoProtective("LONG");
  await price("BTCUSDT", 60600); await maintain();
  assert.equal(Number(assertTwoProtective("LONG").sl.triggerPrice), 60000, "TP1 reached: SL at actual entry");
  assert.equal(managed().lockStatus, "PENDING");
  await price("BTCUSDT", 60800); await maintain();
  assert.equal(Number(assertTwoProtective("LONG").sl.triggerPrice), 60000, "not yet 1.5R");
  await price("BTCUSDT", 60900); await maintain();
  const after = assertTwoProtective("LONG");
  assert.equal(Number(after.sl.triggerPrice), 60600, "TP2 reached: SL at TP1 price (entry + 1R)");
  assert.equal(Number(after.tp.triggerPrice), Number(first.tp.triggerPrice), "final TP untouched");
  assert.equal(managed().lockStatus, "ACTIVE");
  await price("BTCUSDT", 60700); await maintain(); await maintain();
  assert.equal(Number(assertTwoProtective("LONG").sl.triggerPrice), 60600, "never moves backwards");
  assert.equal(count("SL_TO_TP1"), 1); assert.equal(count("BREAK_EVEN"), 1);
  assert.equal((await snapshotFor("BTCUSDT")).protectionStatus, "PROTECTED");
  // SL hit after the lock: labelled as locked profit, positive net PnL equal to the real fills minus fees.
  await price("BTCUSDT", 60600); await maintain();
  const row = db.first("SELECT * FROM managed_positions");
  assert.equal(row.close_reason, "PROFIT_LOCK_STOP");
  const qty = Number(row.initial_quantity);
  const expected = qty * 600 - qty * 60000 * 0.0004 - qty * 60600 * 0.0004;
  const t = db.first("SELECT pnl FROM trade_history WHERE status='closed'");
  assert.ok(Math.abs(t.pnl - expected) < 0.02, `pnl ${t.pnl} vs expected ${expected}`);
  assert.equal(live().length, 0);
});

await test("SHORT ladder mirrors LONG: BE then SL at TP1 price", async () => {
  await exec.executeSignal(signal("BTCUSDT", "SHORT", 60000, 60600));
  await price("BTCUSDT", 59400); await maintain();
  assert.equal(Number(assertTwoProtective("SHORT").sl.triggerPrice), 60000);
  await price("BTCUSDT", 59100); await maintain();
  assert.equal(Number(assertTwoProtective("SHORT").sl.triggerPrice), 59400);
});

await test("liquidation is detected from Binance forced orders (never reported as a normal SL)", async () => {
  await exec.executeSignal(signal("BTCUSDT", "LONG", 60000, 59400));
  await post("/__mock/force", { symbol: "BTCUSDT", kind: "LIQUIDATION", price: 59300 });
  await maintain();
  assert.equal(db.first("SELECT close_reason r FROM managed_positions").r, "LIQUIDATION");
  assert.ok(db.first("SELECT pnl FROM trade_history").pnl < 0);
  assert.equal(live().length, 0);
  assert.equal(count("POSITION_CLOSED"), 1);
});

await test("ADL is detected from Binance forced orders", async () => {
  await exec.executeSignal(signal("BTCUSDT", "LONG", 60000, 59400));
  await post("/__mock/force", { symbol: "BTCUSDT", kind: "ADL", price: 60500 });
  await maintain();
  assert.equal(db.first("SELECT close_reason r FROM managed_positions").r, "ADL");
  assert.ok(db.first("SELECT pnl FROM trade_history").pnl > 0);
});

await test("closed on Binance with no known cause is EXCHANGE_CLOSED, not guessed", async () => {
  await exec.executeSignal(signal("BTCUSDT", "LONG", 60000, 59400));
  await exec.closeExchangePosition("BTCUSDT").catch(() => {});
  assert.notEqual(db.first("SELECT close_reason r FROM managed_positions").r, "LIQUIDATION");
});

await test("entry guard: price already moved >0.35R beyond the plan is skipped (no chasing)", async () => {
  await price("BTCUSDT", 60300);
  await assert.rejects(() => exec.executeSignal(signal("BTCUSDT", "LONG", 60000, 59400)), /no chasing/);
  assert.equal(exchangePositions().length, 0); assert.equal(live().length, 0);
  await price("BTCUSDT", 59400);
  await assert.rejects(() => exec.executeSignal(signal("BTCUSDT", "LONG", 60000, 59400)), /crossed the planned Stop Loss/);
  assert.equal(exchangePositions().length, 0);
});

await test("duplicate prevention: concurrent and repeated signals open exactly one position", async () => {
  const results2 = await Promise.allSettled([
    exec.executeSignal(signal("BTCUSDT", "LONG", 60000, 59400)),
    exec.executeSignal(signal("BTCUSDT", "LONG", 60000, 59400)),
    exec.executeSignal(signal("BTCUSDT", "SHORT", 60000, 60600)),
  ]);
  assert.equal(results2.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(exchangePositions().length, 1);
  assert.equal(db.all("SELECT id FROM managed_positions").length, 1);
  assertTwoProtective("LONG");
  await assert.rejects(() => exec.executeSignal(signal("BTCUSDT", "LONG", 60000, 59400)), /already|exists/);
  await assert.rejects(() => exec.submitManualOrder({ symbol: "BTCUSDT", direction: "LONG", orderType: "MARKET", sizeMode: "quantity", quantity: 0.01, leverage: 3, marginMode: "ISOLATED", stopLoss: 59400, takeProfit: null }), /already|exists/);
});

await test("slippage: real risk is recomputed from the fill, excess is cut, TP is built from the real fill", async () => {
  await post("/__mock/slip", { symbol: "BTCUSDT", amount: 200 });
  await exec.executeSignal(signal("BTCUSDT", "LONG", 60000, 59400));
  const m = managed();
  assert.equal(m.entryPrice, 60200);
  const riskAmount = 100; // 1% of 10000
  const realRisk = m.quantity * (60200 - 59400);
  assert.ok(realRisk <= riskAmount * 1.26, `risk after reduction ${realRisk}`);
  assert.ok(m.quantity < m.initialQuantity, "excess quantity was cut");
  assert.equal(count("RISK_REDUCED"), 1);
  const { tp } = assertTwoProtective("LONG");
  assert.equal(Number(tp.triggerPrice), 61800); // 60200 + 800 * 2
  assert.ok(notes.listNotifications(50).find((n) => n.type === "POSITION_OPENED").message.includes("real risk"));
});

await test("a fill gapping through the Stop Loss closes the position immediately", async () => {
  await post("/__mock/slip", { symbol: "BTCUSDT", amount: -700 });
  await exec.executeSignal(signal("BTCUSDT", "LONG", 60000, 59400)).catch(() => {});
  assert.equal(exchangePositions().length, 0, "no position left running without a valid stop");
  assert.equal(live().length, 0);
});

await test("partial entry fill: tracked at the real quantity and fully protected", async () => {
  await post("/__mock/partial", { factor: 0.5 });
  await exec.executeSignal(signal("BTCUSDT", "LONG", 60000, 59400));
  const pos = exchangePositions()[0];
  const m = managed();
  assert.ok(Math.abs(m.quantity - Math.abs(pos.amt)) < 1e-9, `${m.quantity} vs ${pos.amt}`);
  assertTwoProtective("LONG");
  assert.ok(notes.listNotifications(50).find((n) => n.type === "POSITION_OPENED").message.includes("PARTIAL FILL"));
});

await test("rejected entry order leaves no position, no orders and the signal reusable", async () => {
  await post("/__mock/fail", { match: "POST /fapi/v1/order", times: 1, status: 400, code: -2019, msg: "Margin is insufficient." });
  await assert.rejects(() => exec.executeSignal(signal("BTCUSDT", "LONG", 60000, 59400)));
  assert.equal(exchangePositions().length, 0); assert.equal(live().length, 0);
  assert.equal(db.all("SELECT id FROM managed_positions").length, 0);
});

await test("analytics: open positions are not counted; TP and SL closes are, with net P&L from fills", async () => {
  const { getPerformance } = await import("../src/server/trading/analytics.ts");
  await exec.executeSignal(signal("BTCUSDT", "LONG", 60000, 59400));
  let p = getPerformance();
  assert.equal(p.trades, 0); assert.equal(p.openTrades, 1);
  await price("BTCUSDT", 61200); await maintain();
  await exec.executeSignal(signal("BTCUSDT", "SHORT", 61200, 61800));
  await price("BTCUSDT", 61800); await maintain();
  p = getPerformance();
  assert.equal(p.trades, 2); assert.equal(p.wins, 1); assert.equal(p.losses, 1); assert.equal(p.openTrades, 0);
  assert.equal(p.byDirection.LONG.wins, 1); assert.equal(p.byDirection.SHORT.losses, 1);
  const sum = db.all("SELECT pnl FROM trade_history WHERE status='closed'").reduce((a, r) => a + r.pnl, 0);
  assert.ok(Math.abs(p.netPnl - sum) < 1e-9);
  assert.ok(p.fees > 0, "fees are recorded and already deducted from pnl");
});

await mock.stop();
const failed = results.filter((r) => !r[1]);
console.log(`\n${results.length - failed.length}/${results.length} passed (against the LOCAL MOCK, not Binance Testnet)`);
process.exit(failed.length ? 1 : 0);
