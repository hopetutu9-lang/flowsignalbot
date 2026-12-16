// Historical backtest of the SMC strategy on REAL Binance USDT-M Futures klines.
//   node --import tsx scripts/backtest.mjs --symbols BTCUSDT,ETHUSDT,SOLUSDT --days 730
// Options: --symbols A,B  --days N  --cache-dir DIR  --offline  --out report.json
//          --risk 1 --fee 0.04 --slippage 0.02 --rr 2 --equity 1000 --split 0.7
// Downloads 15m candles (public market data, no API key) from fapi.binance.com, caches them as
// JSON, derives 1H/4H from them (UTC-aligned, closed candles only) and prints measured results.
// Nothing is invented: if the data gives fewer than 200 trades the report says so.
import fs from "node:fs";
import path from "node:path";
import { runBacktest, buildReport, DEFAULT_BACKTEST } from "../src/server/trading/backtest.ts";

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => {
  if (a.startsWith("--")) acc.push([a.slice(2), all[i + 1] && !all[i + 1].startsWith("--") ? all[i + 1] : "true"]);
  return acc;
}, []));
const symbols = (args.symbols ?? "BTCUSDT,ETHUSDT,SOLUSDT,BNBUSDT,XRPUSDT").split(",").map((s) => s.trim().toUpperCase());
const days = Number(args.days ?? 730);
const cacheDir = path.resolve(args["cache-dir"] ?? "backtest-cache");
const offline = args.offline === "true";
const STEP = 900_000;
fs.mkdirSync(cacheDir, { recursive: true });

async function fetchKlines(symbol) {
  const file = path.join(cacheDir, `${symbol}-15m.json`);
  let candles = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : [];
  if (offline) return candles;
  const now = Date.now();
  const wanted = now - days * 86_400_000;
  let cursor = candles.length ? candles[candles.length - 1].openTime + STEP : wanted;
  if (candles.length && candles[0].openTime > wanted + 7 * 86_400_000) { candles = []; cursor = wanted; }
  while (cursor < now - STEP) {
    const url = `https://fapi.binance.com/fapi/v1/klines?symbol=${symbol}&interval=15m&startTime=${cursor}&limit=1500`;
    const res = await fetch(url);
    if (res.status === 429 || res.status === 418) { await new Promise((r) => setTimeout(r, 5000)); continue; }
    if (!res.ok) throw new Error(`Binance klines ${symbol}: HTTP ${res.status}`);
    const rows = await res.json();
    if (!rows.length) break;
    for (const r of rows) {
      const closeTime = Number(r[6]);
      if (closeTime >= now) continue; // never use a candle that has not closed
      candles.push({ openTime: Number(r[0]), open: +r[1], high: +r[2], low: +r[3], close: +r[4], volume: +r[5], closeTime, closed: true });
    }
    cursor = Number(rows[rows.length - 1][0]) + STEP;
    await new Promise((r) => setTimeout(r, 120));
  }
  fs.writeFileSync(file, JSON.stringify(candles));
  return candles;
}

const overrides = {
  ...(args.risk && { riskPct: Number(args.risk) }), ...(args.fee && { takerFeePct: Number(args.fee) }),
  ...(args.slippage && { slippagePct: Number(args.slippage) }), ...(args.rr && { takeProfitRR: Number(args.rr) }),
  ...(args.equity && { startEquity: Number(args.equity) }), ...(args.split && { inSampleFraction: Number(args.split) }),
};
const settings = { ...DEFAULT_BACKTEST, ...overrides };
const all = [];
const perSymbol = [];
for (const symbol of symbols) {
  const candles = await fetchKlines(symbol);
  if (candles.length < 1000) { console.error(`${symbol}: only ${candles.length} candles, skipped`); continue; }
  const result = runBacktest(symbol, candles, overrides);
  all.push(...result.trades);
  perSymbol.push({ symbol, candles: candles.length, from: new Date(result.from).toISOString(), to: new Date(result.to).toISOString(), trades: result.trades.length, skipped: result.skipped });
}
const report = buildReport(all, settings.startEquity);
const fmt = (s) => `trades ${s.trades} | win rate ${s.winRate.toFixed(1)}% | PF ${s.profitFactor === null ? "n/a" : s.profitFactor.toFixed(2)} | net ${s.netPnl.toFixed(2)} | maxDD ${s.maxDrawdown === undefined ? "n/a" : s.maxDrawdown.toFixed(2)}${s.maxDrawdownPct == null ? "" : ` (${s.maxDrawdownPct.toFixed(1)}%)`} | avg win ${s.avgWin.toFixed(2)} / avg loss ${s.avgLoss.toFixed(2)}`;
console.log(`\nSMC BACKTEST (real klines, assumptions: fee ${settings.takerFeePct}%/side, slippage ${settings.slippagePct}%, risk ${settings.riskPct}%/trade, RR ${settings.takeProfitRR})`);
for (const s of perSymbol) console.log(`  ${s.symbol}: ${s.candles} candles ${s.from.slice(0, 10)} -> ${s.to.slice(0, 10)}, ${s.trades} trades`);
console.log(`\nALL      ${fmt(report.total)}\nIN-SAMPLE  ${fmt(report.inSample)}\nOUT-OF-SAMPLE ${fmt(report.outOfSample)}`);
for (const [k, v] of Object.entries(report.byRegime)) console.log(`regime ${k.padEnd(9)} ${fmt(v)}`);
console.log(`LONG  ${fmt(report.total.byDirection.LONG)}\nSHORT ${fmt(report.total.byDirection.SHORT)}`);
console.log(`exits ${JSON.stringify(report.exits)}  | >=200 trades: ${report.meetsTradeTarget ? "yes" : "NO"}`);
for (const n of report.notes) console.log(`NOTE: ${n}`);
if (args.out) fs.writeFileSync(args.out, JSON.stringify({ settings, perSymbol, report, trades: all }, null, 1));
