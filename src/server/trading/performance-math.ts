/** One closed trade as stored in trade_history. */
export type ClosedTradeRow = {
  id: number;
  symbol: string;
  direction: "LONG" | "SHORT";
  pnl: number;
  fees: number | null;
  closed_at: string | null;
  pnl_confirmed: number | null;
};

export interface BucketStats {
  trades: number;
  wins: number;
  losses: number;
  breakeven: number;
  winRate: number;
  netPnl: number;
  grossProfit: number;
  grossLoss: number;
  /** null when there are no losing trades (undefined, never Infinity). */
  profitFactor: number | null;
  avgWin: number;
  avgLoss: number;
  fees: number;
}

export interface PerformanceStats extends BucketStats {
  maxDrawdown: number;
  maxDrawdownPct: number | null;
  expectancy: number;
  openTrades: number;
  /** Closed trades whose P&L Binance could not confirm: shown, never counted in the statistics. */
  unconfirmedClosed: number;
  byPair: Array<BucketStats & { symbol: string }>;
  byDirection: { LONG: BucketStats; SHORT: BucketStats };
}

const EPS = 1e-9;

function bucket(rows: ClosedTradeRow[]): BucketStats {
  let wins = 0, losses = 0, breakeven = 0, grossProfit = 0, grossLoss = 0, fees = 0;
  for (const row of rows) {
    const pnl = Number(row.pnl);
    fees += Number(row.fees ?? 0);
    if (pnl > EPS) { wins += 1; grossProfit += pnl; }
    else if (pnl < -EPS) { losses += 1; grossLoss += -pnl; }
    else breakeven += 1;
  }
  return {
    trades: rows.length, wins, losses, breakeven,
    winRate: rows.length ? (wins / rows.length) * 100 : 0,
    netPnl: grossProfit - grossLoss,
    grossProfit, grossLoss,
    profitFactor: grossLoss > EPS ? grossProfit / grossLoss : null,
    avgWin: wins ? grossProfit / wins : 0,
    avgLoss: losses ? -grossLoss / losses : 0,
    fees,
  };
}

/**
 * Pure: statistics over CLOSED trades only. `pnl` is already net of fees and funding (it is the
 * settled figure from Binance's fills). Rows whose P&L was not confirmed are excluded, open
 * trades are only counted. Max drawdown is measured on the realized equity curve in closing order.
 */
export function computePerformance(
  rows: ClosedTradeRow[],
  options: { openTrades?: number; startingEquity?: number | null } = {},
): PerformanceStats {
  const confirmed = rows.filter((row) => row.pnl_confirmed !== 0);
  const ordered = [...confirmed].sort((a, b) =>
    String(a.closed_at ?? "").localeCompare(String(b.closed_at ?? "")) || a.id - b.id);
  const base = bucket(ordered);

  let equity = options.startingEquity ?? 0;
  let peak = equity, maxDd = 0, maxDdPct: number | null = null;
  for (const row of ordered) {
    equity += Number(row.pnl);
    if (equity > peak) peak = equity;
    const dd = peak - equity;
    if (dd > maxDd) {
      maxDd = dd;
      maxDdPct = options.startingEquity != null && peak > 0 ? (dd / peak) * 100 : null;
    }
  }
  const symbols = [...new Set(ordered.map((row) => row.symbol))].sort();
  return {
    ...base,
    maxDrawdown: maxDd,
    maxDrawdownPct: maxDdPct,
    expectancy: ordered.length ? base.netPnl / ordered.length : 0,
    openTrades: options.openTrades ?? 0,
    unconfirmedClosed: rows.length - confirmed.length,
    byPair: symbols
      .map((symbol) => ({ symbol, ...bucket(ordered.filter((row) => row.symbol === symbol)) }))
      .sort((a, b) => b.netPnl - a.netPnl),
    byDirection: {
      LONG: bucket(ordered.filter((row) => row.direction === "LONG")),
      SHORT: bucket(ordered.filter((row) => row.direction === "SHORT")),
    },
  };
}

