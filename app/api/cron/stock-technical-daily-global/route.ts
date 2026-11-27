// Daily incremental refresh for stock_technical, covering the 15 overseas markets that were
// never wired into any daily refresh (confirmed VERIFIED 2026-11-27: China A-shares alone had
// 7,359/7,363 active stocks, 99.9%, stuck since 2026-07~08 -- same root cause as the earlier
// TW/US gap: a market simply never got scheduled, not a data-source problem; stock_history for
// these markets is updated daily by tw-data-updater's own cron, confirmed separately). Shares
// the exact same compute/write logic as stock-technical-daily / stock-technical-daily-us (see
// lib/cron/stockTechnicalDaily.ts) -- only the "which market" selection differs, taken from the
// `market` query param instead of a hardcoded country, so one route serves all 15 markets with
// per-market schedule entries in vercel.json (staggered 10 minutes apart, see that file) instead
// of 15 near-duplicate route files.
import { isAuthorizedCron, unauthorizedCron } from "@/lib/cron/authorize";
import { beginRun, finishRun } from "@/lib/cloud-ingestion/runContext";
import { findStaleGlobalStocks, refreshStockTechnical, GLOBAL_TECHNICAL_MARKETS } from "@/lib/cron/stockTechnicalDaily";
import { isStockTechnicalSyncWriteEnabledGlobal } from "@/lib/cron/stockTechnicalWriteGate";
import { inForbiddenWindowTaipei } from "@/lib/data-platform/web/stockYahooHkProfile";

export const runtime = "nodejs";
export const maxDuration = 280;
export const dynamic = "force-dynamic";

const BATCH_SIZE = 100;
const TIME_BUDGET_MS = 250_000;

export async function GET(request: Request) {
  if (!isAuthorizedCron(request)) return unauthorizedCron();
  const market = new URL(request.url).searchParams.get("market")?.trim().toUpperCase() ?? "";
  if (!GLOBAL_TECHNICAL_MARKETS[market]) {
    return Response.json({ ok: false, error: "UNKNOWN_MARKET", market, supported: Object.keys(GLOBAL_TECHNICAL_MARKETS) }, { status: 400 });
  }
  const started = Date.now();
  const JOB = `STOCK_TECHNICAL_DAILY_GLOBAL_${market}`;
  const runKey = `stock-technical-daily-global-${market.toLowerCase()}:${new Date().toISOString().slice(0, 10)}`;
  const { runId, skipped } = await beginRun({ jobName: JOB, provider: "INTERNAL_COMPUTE", runKey, universeCount: 0, batchSize: BATCH_SIZE, checkpointBefore: null });
  if (skipped) return Response.json({ ok: true, task: "stock-technical-daily-global", market, skipped: true });

  const writeEnabled = isStockTechnicalSyncWriteEnabledGlobal();
  let cursor: string | null = null;
  let totalStale = 0, totalWritten = 0, totalChecked = 0;
  let reachedEnd = false;
  const failed: { ticker: string; reason: string }[] = [];
  try {
    // 跟stock-technical-daily-us同一套規則：凌晨01:00-05:30台北時間不跑大量運算工作，批次內
    // 進到禁止時段就先停在這批次，下次排程（或下個批次因為stale清單自然排除已補完的股票）接續。
    while (Date.now() - started < TIME_BUDGET_MS && !inForbiddenWindowTaipei()) {
      const stale = await findStaleGlobalStocks(market, BATCH_SIZE, cursor);
      if (stale.length === 0) { reachedEnd = true; break; }
      for (const s of stale) {
        totalChecked++;
        try {
          const r = await refreshStockTechnical(s.id, s.latestTechnicalDate, writeEnabled);
          totalStale += r.rowsComputed > 0 ? 1 : 0;
          totalWritten += r.rowsWritten;
        } catch (e) {
          failed.push({ ticker: s.ticker, reason: (e as Error).message });
        }
      }
      cursor = stale[stale.length - 1].ticker;
      if (stale.length < BATCH_SIZE) { reachedEnd = true; break; }
      if (Date.now() - started >= TIME_BUDGET_MS) break;
    }
    await finishRun(runId, JOB, "INTERNAL_COMPUTE", started, {
      status: failed.length > 0 && totalWritten === 0 ? "PARTIAL" : "COMPLETED",
      attempted: totalChecked, completed: totalStale, inserted: totalWritten, updated: 0,
      failed: failed.length, retryableFailures: failed.length, checkpointAfter: null,
      details: { market, writeEnabled, cursor, reachedEnd },
    });
    return Response.json({ ok: true, task: "stock-technical-daily-global", market, writeEnabled, totalChecked, totalStale, totalWritten, failed, cursor, reachedEnd });
  } catch (e) {
    await finishRun(runId, JOB, "INTERNAL_COMPUTE", started, { status: "FAILED", attempted: totalChecked, completed: 0, inserted: totalWritten, updated: 0, failed: 1, retryableFailures: 1, checkpointAfter: null, error: (e as Error).message });
    return Response.json({ ok: false, task: "stock-technical-daily-global", market, error: (e as Error).message }, { status: 500 });
  }
}
