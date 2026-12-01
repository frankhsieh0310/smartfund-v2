// 2026-12-01（功能與數據完整度總盤點，技術決定第1項）: 原本macro-production-daily（含5檔FRED
// 公債殖利率DGS3MO/DGS2/DGS5/DGS10/DGS30，見config/asset-provider-registry.json的MACRO區段）
// 是靠已停擺的Railway服務觸發，2026-08-18後沒再跑過。這支路由改在Vercel serverless function
// 裡呼叫同一支script（scripts/data/daily/run-production-macro-daily.ts）重構出來的
// runMacroDailyOnce()，同一套抓取/寫入邏輯，不是另外寫一套。用內部時間預算讓單次呼叫不超過
// maxDuration，靠既有的lifecycle checkpoint機制在多次呼叫之間接續（見該script的註解）。
import { isAuthorizedCron, unauthorizedCron } from "@/lib/cron/authorize";
import { runMacroDailyOnce, JOB_ID } from "@/scripts/data/daily/run-production-macro-daily";

export const runtime = "nodejs";
export const maxDuration = 280;
export const dynamic = "force-dynamic";

const TIME_BUDGET_MS = 230_000; // 留一些餘裕給maxDuration=280s

export async function GET(request: Request) {
  if (!isAuthorizedCron(request)) return unauthorizedCron();
  const owner = `vercel-cron:${process.env.VERCEL_DEPLOYMENT_ID ?? "local"}:${Date.now()}`;
  try {
    const result = await runMacroDailyOnce({ owner, deadlineMs: TIME_BUDGET_MS });
    const scanComplete = "scanComplete" in result ? result.scanComplete : true; // SKIPPED_* 視為這次呼叫沒有更多事要做
    return Response.json({ ok: true, task: "production-macro-daily", jobId: JOB_ID, ...result, scan_complete: scanComplete });
  } catch (e) {
    return Response.json({ ok: false, task: "production-macro-daily", jobId: JOB_ID, error: (e as Error).message, scan_complete: false }, { status: 500 });
  }
}
