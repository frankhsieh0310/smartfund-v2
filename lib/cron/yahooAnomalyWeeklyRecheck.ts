// 2026-12-19（第十九輪項目五之3）：每週低頻重查被標記 SUSPENDED 的股票，雅虎資料若已恢復正常
// 就把 status 改回 ACTIVE。判定規則跟第十八輪驗證16檔異常時用的規則完全一致（見第十八輪報告）：
// candleCount>=300（5年日K正常約1,254根，不到300代表嚴重缺漏）且 firstTradeDate 不是共用錯誤
// 哨兵值 1784295000，才視為已恢復；否則繼續維持 SUSPENDED，不猜、不強制恢復。
// write gate 預設關閉（YAHOO_ANOMALY_RECHECK_WRITE，見 isYahooAnomalyRecheckWriteEnabled()），
// shadow-mode先只查不寫。429/403立即停止整批、不重試、不繼續查下一檔（跟第十八輪驗證時同一條
// 「遇429/403停下回報，不准繞過」規則）。
import { prisma } from "@/lib/prisma";

const UA = "Mozilla/5.0 (SmartFund Exchange Daily Production)";
const SENTINEL_FIRST_TRADE_DATE = 1784295000;
const MIN_HEALTHY_CANDLES = 300;
export const RECHECK_REQUEST_DELAY_MS = 5_000;

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class YahooRateLimitError extends Error {
  constructor(public httpStatus: number) { super(`YAHOO_HTTP_${httpStatus}`); }
}

export type AnomalyCheckResult = { candleCount: number; firstTradeDate: number | null; healthy: boolean };

export async function checkYahooAnomaly(yahooSymbol: string): Promise<AnomalyCheckResult> {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(yahooSymbol)}?range=5y&interval=1d`;
  const res = await fetch(url, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(15_000) });
  if (res.status === 429 || res.status === 403) throw new YahooRateLimitError(res.status);
  if (!res.ok) throw new Error(`YAHOO_HTTP_${res.status}`);
  const json = await res.json();
  const result = json?.chart?.result?.[0];
  const candleCount: number = result?.timestamp?.length ?? 0;
  const firstTradeDate: number | null = result?.meta?.firstTradeDate ?? null;
  const healthy = candleCount >= MIN_HEALTHY_CANDLES && firstTradeDate !== SENTINEL_FIRST_TRADE_DATE;
  return { candleCount, firstTradeDate, healthy };
}

export type RecheckOutcome = { stockId: string; ticker: string; result?: AnomalyCheckResult; restored: boolean; error?: string };

/** One SUSPENDED stock's recheck; writes stocks.status back to ACTIVE only when writeEnabled and
 * the chart now looks healthy. Never writes anything else (latest_date/latest_close untouched --
 * the next normal price-sync cron picks those up on its own schedule once ACTIVE again). */
export async function recheckOneStock(
  stock: { id: string; ticker: string; yahooSymbol: string },
  writeEnabled: boolean,
): Promise<RecheckOutcome> {
  const result = await checkYahooAnomaly(stock.yahooSymbol);
  if (!result.healthy) return { stockId: stock.id, ticker: stock.ticker, result, restored: false };
  if (!writeEnabled) return { stockId: stock.id, ticker: stock.ticker, result, restored: false, error: "write gate關閉（shadow mode），只比對不寫入" };
  await prisma.$executeRawUnsafe(`UPDATE stocks SET status = 'ACTIVE' WHERE id = $1 AND status = 'SUSPENDED'`, stock.id);
  return { stockId: stock.id, ticker: stock.ticker, result, restored: true };
}
