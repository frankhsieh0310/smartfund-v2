// 2026-12-02（功能與數據完整度總盤點 第1項）: 日本MOF+歐元區ECB官方每日殖利率，搬離已停擺
// 3.5個月的本機/Railway pipeline。兩個來源都是單次或少量HTTP請求（不需要bounded batch+workflow
// loop，不像ETF/Fund那種上萬筆的backfill），一次呼叫內跑完。
import { isAuthorizedCron, unauthorizedCron } from "@/lib/cron/authorize";
import { beginRun, finishRun } from "@/lib/cloud-ingestion/runContext";
import { syncJapanGovernmentYield, syncEuroAreaGovernmentYield } from "@/lib/cron/governmentYieldSync";

export const runtime = "nodejs";
export const maxDuration = 60;
export const dynamic = "force-dynamic";

const JOB = "CLOUD_GOVERNMENT_YIELD_SYNC";

export async function GET(request: Request) {
  if (!isAuthorizedCron(request)) return unauthorizedCron();
  const started = Date.now();
  const runKey = `${JOB}:${new Date().toISOString().slice(0, 10)}`;
  const { runId, skipped } = await beginRun({ jobName: JOB, provider: "OFFICIAL_CENTRAL_BANK", runKey, universeCount: 0, batchSize: 0, checkpointBefore: null });
  if (skipped) return Response.json({ ok: true, job: JOB, skipped: true, runKey });

  const results: Record<string, unknown> = {};
  let failed = 0;
  try {
    results.japan = await syncJapanGovernmentYield();
  } catch (e) {
    results.japan = { error: (e as Error).message };
    failed++;
  }
  try {
    results.euroArea = await syncEuroAreaGovernmentYield();
  } catch (e) {
    results.euroArea = { error: (e as Error).message };
    failed++;
  }

  const attempted = 2;
  const completed = attempted - failed;
  await finishRun(runId, JOB, "OFFICIAL_CENTRAL_BANK", started, {
    status: failed === 0 ? "COMPLETED" : failed === attempted ? "FAILED" : "PARTIAL",
    attempted, completed, inserted: 0, updated: 0, failed, retryableFailures: failed,
    checkpointAfter: null, details: results,
  });
  return Response.json({ ok: true, job: JOB, ...results, runtimeMs: Date.now() - started });
}
