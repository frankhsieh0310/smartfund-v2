// 2026-12-01（功能與數據完整度總盤點 第10項）: corporate_actions的新Vercel版排程，取代已停擺
// 的本機/Railway無限迴圈程式（見 lib/cron/globalCorporateActionsSync.ts 頂部說明）。bounded
// batch + 資料庫checkpoint，跟其他這輪新增的backfill路由同一套模式。
import { isAuthorizedCron, unauthorizedCron } from "@/lib/cron/authorize";
import { prisma } from "@/lib/prisma";
import { beginRun, finishRun, readCheckpoint, writeCheckpoint } from "@/lib/cloud-ingestion/runContext";
import { eligibleUsSecurities, runCorporateActionsBatch } from "@/lib/cron/globalCorporateActionsSync";

export const runtime = "nodejs";
export const maxDuration = 280;
export const dynamic = "force-dynamic";

const JOB = "CLOUD_GLOBAL_CORPORATE_ACTIONS_SYNC";
const CHECKPOINT_KEY = "global-corporate-actions-sync";
const LOCK_WINDOW_MINUTES = 6;
const SOURCE_PROVIDER = "SEC_EDGAR_XBRL";

export async function GET(request: Request) {
  if (!isAuthorizedCron(request)) return unauthorizedCron();
  const url = new URL(request.url);
  // batch上限60：每筆SEC fetch+150ms禮貌間隔，最壞情況遠低於maxDuration=280s，不需要額外的
  // 時間預算中斷邏輯（跟macro-daily那支155檔系列一次全跑不同，這支本來就是小批次）。
  const batch = Math.min(60, Math.max(10, Number(url.searchParams.get("batch")) || 25));
  const started = Date.now();

  const inFlight = await prisma.$queryRawUnsafe<Array<{ job_id: string }>>(
    `SELECT job_id FROM production_scheduler_runs
      WHERE job_id = $1 AND status = 'IN_PROGRESS' AND started_at > NOW() - ($2 || ' minutes')::interval
      LIMIT 1`,
    JOB, LOCK_WINDOW_MINUTES,
  );
  if (inFlight.length) return Response.json({ ok: true, task: "global-corporate-actions-sync", skipped: true, reason: "SKIP_LOCKED", scan_complete: false });

  const cpBefore = await readCheckpoint(CHECKPOINT_KEY);
  const runKey = `${JOB}:${started}`;
  const { runId, skipped } = await beginRun({ jobName: JOB, provider: SOURCE_PROVIDER, runKey, universeCount: 0, batchSize: batch, checkpointBefore: cpBefore });
  if (skipped) return Response.json({ ok: true, task: "global-corporate-actions-sync", skipped: true, reason: "DUPLICATE_RUN_KEY", scan_complete: false });

  try {
    const universe = await eligibleUsSecurities();
    const afterId = (cpBefore?.lastSymbol as string | undefined) ?? null;
    const startIndex = afterId ? universe.ready.findIndex((s) => s.id === afterId) + 1 : 0;
    let candidates = universe.ready.slice(startIndex, startIndex + batch);
    let wrapped = false;
    if (candidates.length === 0 && universe.ready.length > 0) {
      candidates = universe.ready.slice(0, batch);
      wrapped = true;
    }

    const { outcomes, totalEventsWritten } = await runCorporateActionsBatch(candidates, universe.byTicker);
    const ok = outcomes.filter((o) => o.status === "OK").length;
    const failed = outcomes.filter((o) => o.status === "ERROR").length;

    const lastSymbol = outcomes.length ? outcomes[outcomes.length - 1].securityId : afterId;
    const scanComplete = wrapped || startIndex + candidates.length >= universe.ready.length;
    const cpAfter = {
      lastSymbol: scanComplete ? null : lastSymbol,
      processed: (cpBefore?.processed ?? 0) + outcomes.length,
      succeeded: (cpBefore?.succeeded ?? 0) + ok,
      failed: (cpBefore?.failed ?? 0) + failed,
    };
    await writeCheckpoint(JOB, CHECKPOINT_KEY, runId, cpAfter);

    const details = {
      trigger: "CLOUD_SCHEDULED", attempted: outcomes.length, succeeded: ok, failed, events_written: totalEventsWritten,
      eligible_securities: universe.securities.length, ready_securities: universe.ready.length, wrapped, scan_complete: scanComplete,
      checkpoint_before: cpBefore, checkpoint_after: cpAfter, runtime_ms: Date.now() - started, sample_outcomes: outcomes.slice(0, 10),
    };
    await finishRun(runId, JOB, SOURCE_PROVIDER, started, {
      status: outcomes.length > 0 && ok === 0 ? "PARTIAL" : "COMPLETED",
      attempted: outcomes.length, completed: ok, inserted: totalEventsWritten, updated: 0, failed, retryableFailures: failed,
      checkpointAfter: { ...cpAfter, updatedAt: new Date().toISOString() }, details,
    });
    return Response.json({ ok: true, task: "global-corporate-actions-sync", ...details });
  } catch (e) {
    await finishRun(runId, JOB, SOURCE_PROVIDER, started, {
      status: "FAILED", attempted: 0, completed: 0, inserted: 0, updated: 0, failed: 1, retryableFailures: 1,
      checkpointAfter: cpBefore, error: (e as Error).message,
    });
    return Response.json({ ok: false, task: "global-corporate-actions-sync", error: (e as Error).message, scan_complete: false }, { status: 500 });
  }
}
