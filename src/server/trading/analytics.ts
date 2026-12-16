import { all } from "./database";
import { computePerformance, type ClosedTradeRow, type PerformanceStats } from "./performance-math";

export * from "./performance-math";

export function getPerformance(startingEquity?: number | null): PerformanceStats {
  const rows = all<ClosedTradeRow>(
    "SELECT id, symbol, direction, pnl, fees, closed_at, pnl_confirmed FROM trade_history WHERE status = 'closed'",
  );
  const open = all<{ n: number }>("SELECT COUNT(*) AS n FROM trade_history WHERE status = 'open'")[0]?.n ?? 0;
  return computePerformance(rows, { openTrades: Number(open), startingEquity });
}
