// Durable-workflow bootstrap. A single daily Vercel Cron hits this (Bearer CRON_SECRET) and it
// start()s a durable Workflow run that self-paces the ingestion batches with sleep(). No GitHub
// scheduler, no external secret sync, no Windows, no per-hour manual operation.
//
//   ?workflow=full   (default) -> ingestionCycle: 5 bounded batches, sleep between, ~24h of passes
//   ?workflow=poc              -> ingestionCyclePoc: 1 small ETF batch -> sleep 60s -> 1 small NAV batch
//   ?workflow=retry            -> retryProbeWorkflow: controlled transient-error step + auto-retry
//   ?workflow=consensus        -> consensusCycle: 8 consensus-ingest passes 3h apart + aggregate
//   ?workflow=consensus-poc    -> consensusCyclePoc: 1 tiny ingest -> 60s -> aggregate
//   ?workflow=yahoo-etf-full-sweep -> etfFullSweepCycle: loops the bounded cloud ETF full-sweep
//     endpoint (checkpoint 'yahoo-etf-full-sweep') until it wraps a full lap. Idempotent to
//     re-bootstrap: the endpoint's own checkpoint + concurrency lock make a second run a no-op
//     while the first is still in flight. The daily cron below only re-starts it if a prior run
//     ended (e.g. a redeploy) without finishing.
//   ?workflow=yahoo-etf-enrich-repair -> etfEnrichRepairCycle: loops the bounded cloud enrich-repair
//     endpoint (production_scheduler_failures, job_id=YAHOO_ETF_ENRICH_REPAIR) until the queue is
//     drained for this pass.
//   ?workflow=yahoo-fund-full-sweep -> fundFullSweepCycle: discovers the US mutual-fund universe once
//     then loops the bounded cloud fund full-sweep endpoint (checkpoint 'yahoo-fund-full-sweep').
//   ?workflow=yahoo-fund-enrich-repair -> fundEnrichRepairCycle: loops the bounded cloud fund
//     enrich-repair endpoint (job_id=YAHOO_FUND_ENRICH_REPAIR) until the queue is drained.
//   ?workflow=yahoo-etf-distribution-backfill -> etfDistributionBackfillCycle: loops the bounded
//     dividend-only backfill endpoint (job_id=YAHOO_ETF_DISTRIBUTION_BACKFILL) for ETFs the full sweep
//     already priced but never captured distribution history for. Independent of the full sweep.
//   ?workflow=yahoo-stock-dividend-backfill -> stockDividendBackfillCycle: same pattern as the ETF
//     distribution backfill above, but for individual stocks (job_id=YAHOO_STOCK_DIVIDEND_BACKFILL),
//     writing to the new stock_distribution_events table (2026-12-01, 功能與數據完整度總盤點 B6).
//   ?workflow=production-macro-daily -> productionMacroDailyCycle: FRED/ECB/IMF/OECD/World Bank macro
//     series daily sync (job_id=macro-production-daily，含5檔FRED公債殖利率DGS3MO/DGS2/DGS5/
//     DGS10/DGS30），搬離已停擺的Railway服務，改走同一套lifecycle checkpoint機制
//     （2026-12-01，功能與數據完整度總盤點 技術決定第1項）。
//   ?workflow=global-corporate-actions-sync -> globalCorporateActionsSyncCycle: SEC EDGAR XBRL
//     除權息/分割資料，搬離已停擺、用本機檔案記checkpoint的舊程式（2026-12-01，功能與數據
//     完整度總盤點 第10項）。

import { isAuthorizedCron, unauthorizedCron } from "@/lib/cron/authorize";
import { prisma } from "@/lib/prisma";
import { start } from "workflow/api";
import { ingestionCycle, ingestionCyclePoc } from "@/app/workflows/ingestion-cycle";
import { consensusCycle, consensusCyclePoc } from "@/app/workflows/consensus-cycle";
import { retryProbeWorkflow } from "@/app/workflows/retry-probe";
import { etfFullSweepCycle } from "@/app/workflows/etf-full-sweep-cycle";
import { etfEnrichRepairCycle } from "@/app/workflows/etf-enrich-repair-cycle";
import { fundFullSweepCycle } from "@/app/workflows/fund-full-sweep-cycle";
import { fundEnrichRepairCycle } from "@/app/workflows/fund-enrich-repair-cycle";
import { etfDistributionBackfillCycle } from "@/app/workflows/etf-distribution-backfill-cycle";
import { stockDividendBackfillCycle } from "@/app/workflows/stock-dividend-backfill-cycle";
import { productionMacroDailyCycle } from "@/app/workflows/production-macro-daily-cycle";
import { globalCorporateActionsSyncCycle } from "@/app/workflows/global-corporate-actions-sync-cycle";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// 2026-12-10 VERIFIED：YAHOO_ETF_FULL_SWEEP這個job實測在production_scheduler_runs裡近90天
// 每天都有約130~150筆紀錄、幾乎沒有空檔（連續兩天的gap中位數只有284秒），跟vercel.json設計的
// 「每週一、四各觸發一次」完全對不上——etf-full-sweep-cycle.ts的while迴圈本身一wrapped就會
// return，不會自己繼續下一圈，所以不是這支workflow自己迴圈不停；比較可能是bootstrap這支route
// 本身在被觸發時（不管是週一/四的cron、或是其他情況重打到這條路徑）沒有檢查「上一輪還在跑/
// 剛跑完沒多久」就直接start()一個新的workflow實例，多個實例的呼叫彼此交錯，看起來就像沒有
// 停過。在這裡加一層跟其他workflow分開的保護：如果最近24小時內已經有YAHOO_ETF_FULL_SWEEP的
// 紀錄（不管是還在跑還是剛跑完），就不再start()新的一輪，等下一次真正的排程視窗再開始。
async function hasRecentEtfFullSweepActivity(): Promise<boolean> {
  const rows = await prisma.$queryRawUnsafe<Array<{ id: string }>>(
    `SELECT id FROM production_scheduler_runs
      WHERE job_id = 'YAHOO_ETF_FULL_SWEEP' AND started_at > NOW() - interval '24 hours'
      LIMIT 1`,
  );
  return rows.length > 0;
}

export async function GET(request: Request) {
  if (!isAuthorizedCron(request)) return unauthorizedCron();

  const which = (new URL(request.url).searchParams.get("workflow") ?? "full").toLowerCase();

  let run;
  if (which === "poc") run = await start(ingestionCyclePoc, []);
  else if (which === "retry") run = await start(retryProbeWorkflow, []);
  else if (which === "consensus") run = await start(consensusCycle, [{}]);
  else if (which === "consensus-poc") run = await start(consensusCyclePoc, []);
  else if (which === "yahoo-etf-full-sweep") {
    if (await hasRecentEtfFullSweepActivity()) {
      return Response.json({
        ok: true, task: "workflow-bootstrap", workflow: which, skipped: true,
        reason: "RECENT_ACTIVITY_WITHIN_24H", startedAt: new Date().toISOString(),
      });
    }
    run = await start(etfFullSweepCycle, [{}]);
  }
  else if (which === "yahoo-etf-enrich-repair") {
    const qp = new URL(request.url).searchParams;
    const batch = qp.get("batch") ? Number(qp.get("batch")) : undefined;
    const maxSlices = qp.get("maxSlices") ? Number(qp.get("maxSlices")) : undefined;
    run = await start(etfEnrichRepairCycle, [{ batch, maxSlices }]);
  }
  else if (which === "yahoo-fund-full-sweep") run = await start(fundFullSweepCycle, [{}]);
  else if (which === "yahoo-fund-enrich-repair") {
    const qp = new URL(request.url).searchParams;
    const batch = qp.get("batch") ? Number(qp.get("batch")) : undefined;
    const maxSlices = qp.get("maxSlices") ? Number(qp.get("maxSlices")) : undefined;
    run = await start(fundEnrichRepairCycle, [{ batch, maxSlices }]);
  }
  else if (which === "yahoo-etf-distribution-backfill") {
    const qp = new URL(request.url).searchParams;
    const batch = qp.get("batch") ? Number(qp.get("batch")) : undefined;
    const maxSlices = qp.get("maxSlices") ? Number(qp.get("maxSlices")) : undefined;
    run = await start(etfDistributionBackfillCycle, [{ batch, maxSlices }]);
  }
  else if (which === "yahoo-stock-dividend-backfill") {
    const qp = new URL(request.url).searchParams;
    const batch = qp.get("batch") ? Number(qp.get("batch")) : undefined;
    const maxSlices = qp.get("maxSlices") ? Number(qp.get("maxSlices")) : undefined;
    run = await start(stockDividendBackfillCycle, [{ batch, maxSlices }]);
  }
  else if (which === "production-macro-daily") {
    run = await start(productionMacroDailyCycle, [{}]);
  }
  else if (which === "global-corporate-actions-sync") {
    const qp = new URL(request.url).searchParams;
    const batch = qp.get("batch") ? Number(qp.get("batch")) : undefined;
    const maxSlices = qp.get("maxSlices") ? Number(qp.get("maxSlices")) : undefined;
    run = await start(globalCorporateActionsSyncCycle, [{ batch, maxSlices }]);
  }
  else run = await start(ingestionCycle, [{}]);

  return Response.json({
    ok: true,
    task: "workflow-bootstrap",
    workflow: which,
    runId: (run as { runId?: string })?.runId ?? null,
    startedAt: new Date().toISOString(),
  });
}
