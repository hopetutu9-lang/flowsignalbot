import { all, first, run, insertId } from "./database";
import { marketCandles } from "./exchange";
import { analyzeSmc, type SmcOptions, type SmcResult } from "./smc";
import type { BotSettings, Candle, EnvironmentName, SignalRecord } from "./types";

type TradeDirection = "LONG" | "SHORT";

export { analyzeSmc } from "./smc";

/** Back-compatible entry point used by the scanner and tests. */
export function analyzeSmcCandles(
  symbol: string,
  fourHourInput: Candle[],
  oneHourInput: Candle[],
  fifteenMinuteInput: Candle[],
  timeframes: SmcOptions = {},
): SmcResult {
  return analyzeSmc(symbol, fourHourInput, oneHourInput, fifteenMinuteInput, timeframes);
}

export async function scanSymbol(
  symbol: string,
  settings: BotSettings,
  environment: EnvironmentName,
): Promise<SignalRecord | null> {
  const [fourHour, oneHour, fifteenMinute] = await Promise.all([
    marketCandles(environment, symbol, settings.directionTimeframe, 150),
    marketCandles(environment, symbol, settings.confirmationTimeframe, 150),
    marketCandles(environment, symbol, settings.setupTimeframe, 200),
  ]);
  // Use only closed candles for decisions; the live price is passed solely as a "moved too far" guard.
  const livePrice = fifteenMinute.at(-1)?.close;
  const candidate = analyzeSmc(symbol, fourHour, oneHour, fifteenMinute, {
    directionTimeframe: settings.directionTimeframe,
    confirmationTimeframe: settings.confirmationTimeframe,
    setupTimeframe: settings.setupTimeframe,
    takeProfitRR: settings.takeProfitRR,
    structureFilter: settings.structureFilter,
    orderBlockFilter: settings.orderBlockFilter,
    liquiditySweepFilter: settings.liquiditySweepFilter,
    ...(livePrice === undefined ? {} : { livePrice }),
  });
  return saveSignal(symbol, candidate);
}

export function saveSignal(
  symbol: string,
  value: Omit<SignalRecord, "id" | "createdAt"> & { setupKey?: string },
): SignalRecord | null {
  const tick = Math.max(Math.abs(value.entry) * 0.0005, 0.00000001);
  // An accepted setup is identified by its sweep + break candles, so the same setup can never
  // fire twice even if price (and therefore entry/SL rounding) moves.
  const key = value.setupKey ?? [
    symbol,
    value.direction,
    Math.round(value.entry / tick),
    Math.round(value.stopLoss / tick),
  ].join(":");
  const duplicate = first<{ id: number }>(
    value.status === "accepted"
      ? "SELECT id FROM signals WHERE dedupe_key = ? AND status != 'rejected' ORDER BY id DESC LIMIT 1"
      : "SELECT id FROM signals WHERE dedupe_key = ? AND created_at >= ? ORDER BY id DESC LIMIT 1",
    value.status === "accepted"
      ? [key]
      : [key, new Date(Date.now() - 15 * 60 * 1000).toISOString()],
  );
  if (duplicate) return null;
  const createdAt = new Date().toISOString();
  run(
    `INSERT INTO signals
      (symbol,direction,status,entry,stop_loss,take_profit,timeframe,confirmations_json,reasons_json,created_at,dedupe_key)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    [
      value.symbol,
      value.direction,
      value.status,
      value.entry,
      value.stopLoss,
      value.takeProfit,
      value.timeframe,
      JSON.stringify(value.confirmations),
      JSON.stringify(value.reasons),
      createdAt,
      key,
    ],
  );
  const id = insertId();
  return { ...value, id, createdAt };
}

export function storedSignals(status: string | undefined, limit: number): SignalRecord[] {
  const rows = all<{
    id: number;
    symbol: string;
    direction: TradeDirection;
    status: SignalRecord["status"];
    entry: number;
    stop_loss: number;
    take_profit: number | null;
    timeframe: string;
    confirmations_json: string;
    reasons_json: string;
    created_at: string;
  }>(
    status && status !== "all"
      ? "SELECT * FROM signals WHERE status = ? ORDER BY id DESC LIMIT ?"
      : "SELECT * FROM signals ORDER BY id DESC LIMIT ?",
    status && status !== "all" ? [status, limit] : [limit],
  );
  return rows.map((row) => ({
    id: row.id,
    symbol: row.symbol,
    direction: row.direction,
    status: row.status,
    entry: row.entry,
    stopLoss: row.stop_loss,
    takeProfit: row.take_profit === null ? null : Number(row.take_profit),
    timeframe: row.timeframe,
    confirmations: JSON.parse(row.confirmations_json) as string[],
    reasons: JSON.parse(row.reasons_json) as string[],
    createdAt: row.created_at,
  }));
}
