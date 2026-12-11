// 2026-12-19（第十九輪項目五之3）：每週低頻重查 SUSPENDED 股票，雅虎資料已恢復就改回 ACTIVE。
// 5秒一檔節流、遇429/403立即停止整批（不重試、不繼續查下一檔）。write gate 預設關閉
// （YAHOO_ANOMALY_RECHECK_WRITE，見 yahooAnomalyRecheckWriteGate.ts），部署後先只比對不寫入。
import { isAuthorizedCron, unauthorizedCron } from "@/lib/cron/authorize";
import { beginRun, finishRun } from "@/lib/cloud-ingestion/runContext";
import { prisma } from "@/lib/prisma";
import { recheckOneStock, sleep, RECHECK_REQUEST_DELAY_MS, YahooRateLimitError } from "@/lib/cron/yahooAnomalyWeeklyRecheck";
import { isYahooAnomalyRecheckWriteEnabled } from "@/lib/cron/yahooAnomalyRecheckWriteGate";

export const runtime = "nodejs";
export const maxDuration = 280;
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  if (!isAuthorizedCron(request)) return unauthorizedCron();
  const started = Date.now();
  const JOB = "YAHOO_ANOMALY_WEEKLY_RECHECK";
  const runKey = `yahoo-anomaly-weekly-recheck:${new Date().toISOString().slice(0, 10)}`;
  const { runId, skipped } = await beginRun({ jobName: JOB, provider: "YAHOO", runKey, universeCount: 0, batchSize: 0, checkpointBefore: null });
  if (skipped) return Response.json({ ok: true, task: "yahoo-anomaly-weekly-recheck", skipped: true });

  const writeEnabled = isYahooAnomalyRecheckWriteEnabled();
  const stocks = await prisma.$queryRawUnsafe<{ id: string; ticker: string; yahoo_symbol: string }[]>(
    `SELECT id, ticker, yahoo_symbol FROM stocks WHERE status = 'SUSPENDED' ORDER BY ticker`,
  );

  const results: Array<ReturnType<typeof Object>> = [];
  let stoppedOnRateLimit = false;
  const TIME_BUDGET_MS = 250_000;
  for (const s of stocks) {
    if (Date.now() - started > TIME_BUDGET_MS) break;
    await sleep(RECHECK_REQUEST_DELAY_MS);
    try {
      const outcome = await recheckOneStock({ id: s.id, ticker: s.ticker, yahooSymbol: s.yahoo_symbol }, writeEnabled);
      results.push(outcome);
    } catch (e) {
      if (e instanceof YahooRateLimitError) { stoppedOnRateLimit = true; break; }
      results.push({ stockId: s.id, ticker: s.ticker, restored: false, error: (e as Error).message });
    }
  }

  const restored = results.filter((r: any) => r.restored).length;
  await finishRun(runId, JOB, "YAHOO", started, {
    status: stoppedOnRateLimit ? "PARTIAL" : "COMPLETED",
    attempted: results.length, completed: results.length, inserted: 0, updated: restored,
    failed: results.filter((r: any) => r.error && !r.restored).length, retryableFailures: stoppedOnRateLimit ? 1 : 0, checkpointAfter: null,
  });

  return Response.json({ ok: true, task: "yahoo-anomaly-weekly-recheck", writeEnabled, checked: results.length, restored, stoppedOnRateLimit, results });
}
