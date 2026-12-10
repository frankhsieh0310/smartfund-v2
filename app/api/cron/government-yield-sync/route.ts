// 2026-12-02（功能與數據完整度總盤點 第1項）: 日本MOF+歐元區ECB官方每日殖利率，搬離已停擺
// 3.5個月的本機/Railway pipeline。兩個來源都是單次或少量HTTP請求（不需要bounded batch+workflow
// loop，不像ETF/Fund那種上萬筆的backfill），一次呼叫內跑完。
import { isAuthorizedCron, unauthorizedCron } from "@/lib/cron/authorize";
import { beginRun, finishRun } from "@/lib/cloud-ingestion/runContext";
import { syncJapanGovernmentYield, syncEuroAreaGovernmentYield, syncGermanyGovernmentYield, syncIrsConvergenceYield } from "@/lib/cron/governmentYieldSync";

export const runtime = "nodejs";
// 2026-12-02 VERIFIED（修正bug，不是改規則）：原本60秒遠遠不夠——日本單次fetch最多45秒
// timeout，歐元區10個天期逐一fetch、每個最多45秒timeout+400ms間隔，最糟情況遠超過60秒。
// 今天第一次真正上線那次就卡在IN_PROGRESS超過27分鐘沒結束（被Vercel平台硬殺掉、沒機會呼叫
// finishRun收尾，留下孤兒紀錄），跟其他這個規模的cron一致改成280秒。
export const maxDuration = 280;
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
  // 2026-12-12（第十三輪，VERIFIED根因）：euroArea內部是10個天期逐一fetch、每個最多45秒
  // timeout+400ms間隔，單獨這一步最糟情況就要跑到~454秒，遠超過整支route的280秒maxDuration
  // 預算——VERIFIED今天的PARTIAL run正是euroArea跟排在最後面的irsES一起timeout，不是ES自己
  // 的ECB請求真的卡住，是前面步驟（尤其euroArea）把時間預算吃完，後面的fetch還沒真正送出就被
  // 整支function砍斷。加時間預算守門：每一步開始前先檢查還剩多少時間，不夠就直接跳過（標成
  // SKIPPED_TIME_BUDGET，不算failed），讓今天沒跑到的步驟明天正常重試，而不是當成API本身失敗
  // 去累加retryableFailure。TIME_BUDGET_MS抓220秒，留60秒給finishRun跟回應本身。
  const TIME_BUDGET_MS = 220_000;
  const hasBudget = () => Date.now() - started < TIME_BUDGET_MS;
  try {
    results.japan = await syncJapanGovernmentYield();
  } catch (e) {
    results.japan = { error: (e as Error).message };
    failed++;
  }
  if (hasBudget()) {
    try {
      results.euroArea = await syncEuroAreaGovernmentYield();
    } catch (e) {
      results.euroArea = { error: (e as Error).message };
      failed++;
    }
  } else {
    results.euroArea = { skipped: "TIME_BUDGET_EXCEEDED" };
  }
  if (hasBudget()) {
    try {
      results.germany = await syncGermanyGovernmentYield();
    } catch (e) {
      results.germany = { error: (e as Error).message };
      failed++;
    }
  } else {
    results.germany = { skipped: "TIME_BUDGET_EXCEEDED" };
  }
  // 2026-12-03使用者決定：法/義/西改用ECB IRS月頻率10年期趨同標準利率（見
  // lib/cron/governmentYieldSync.ts的syncIrsConvergenceYield註解）；3個國家用正式單一序列
  // 查詢依序呼叫，不是列舉，禮貌間隔跟德國那段一致。
  for (const country of ["FR", "IT", "ES"] as const) {
    if (!hasBudget()) { results[`irs${country}`] = { skipped: "TIME_BUDGET_EXCEEDED" }; continue; }
    try {
      results[`irs${country}`] = await syncIrsConvergenceYield(country);
    } catch (e) {
      results[`irs${country}`] = { error: (e as Error).message };
      failed++;
    }
    await new Promise((r) => setTimeout(r, 400));
  }

  const attempted = 6;
  const completed = attempted - failed;
  await finishRun(runId, JOB, "OFFICIAL_CENTRAL_BANK", started, {
    status: failed === 0 ? "COMPLETED" : failed === attempted ? "FAILED" : "PARTIAL",
    attempted, completed, inserted: 0, updated: 0, failed, retryableFailures: failed,
    checkpointAfter: null, details: results,
  });
  return Response.json({ ok: true, job: JOB, ...results, runtimeMs: Date.now() - started });
}
