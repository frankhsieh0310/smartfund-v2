// 選股反查：跨市場掛牌名稱歧義判斷 Yahoo 公司全名/總部國家補值 cron（2026-10-25，使用者核准
// 定案）。見lib/cron/stockYahooProfileBackfill.ts。Shadow mode by default
// (STOCK_YAHOO_PROFILE_BACKFILL_WRITE)，同一套run_key/production_scheduler_runs/checkpoint慣例。
import { isAuthorizedCron, unauthorizedCron } from "@/lib/cron/authorize";
import { beginRun, finishRun, readCheckpoint, writeCheckpoint } from "@/lib/cloud-ingestion/runContext";
import { findStocksMissingYahooProfile, backfillOneStockProfile } from "@/lib/cron/stockYahooProfileBackfill";
import { isStockYahooProfileBackfillWriteEnabled } from "@/lib/cron/stockYahooProfileBackfillWriteGate";
import { newRateStats, sleep } from "@/lib/yahoo/productSession";

export const runtime = "nodejs";
export const maxDuration = 280;
export const dynamic = "force-dynamic";

const JOB = "CLOUD_STOCK_YAHOO_PROFILE_BACKFILL";
const PROVIDER = "YAHOO_QUOTE_SUMMARY";
// 2026-10-25（使用者核准範圍）: 範圍從「全部81,766檔active股票」改成「核心母體實際持有的
// 8,121檔」（見stockYahooProfileBackfill.ts），bump checkpoint key讓cursor重新從頭跑，
// 不要卡在舊的、已經跑到字母序中間的游標上，漏掉核心母體裡字母序比較前面的股票。
const CHECKPOINT_KEY = "cloud-stock-yahoo-profile-backfill:ROLLING-v2-core-universe-only";
const BATCH_SIZE = 500;
const TIME_BUDGET_MS = 250_000;
const PACE_MS = 400;
// 2026-11-17（效能修復, Fix 2）: findStocksMissingYahooProfile()（lib/cron/stockYahooProfileBackfill.ts
// 的 "WITH held AS (...) ... yahoo_long_name IS NULL ..." 候選查詢，4.3天內7,594次呼叫、累計
// 19,647秒）每5分鐘被這支cron叫一次（vercel.json排程不變），即使核心母體已經全部補完
// （候選=0）也一樣每5分鐘重新跑一次那個join候選查詢。這裡用既有的 production_scheduler_checkpoints
// 表（沒有新schema）另開一個獨立 checkpoint_key 記錄「上次掃到空清單是什麼時候」，空清單期間
// 直接跳過查詢本身（回SKIPPED，不動主cursor），直到 backoff 時間到才再真正查一次；只要查到非空
// 候選就立刻清掉這個標記，下一輪恢復正常查詢頻率。不改 vercel.json 的 */5 * * * * 排程本身。
const EMPTY_SCAN_CHECKPOINT_KEY = "cloud-stock-yahoo-profile-backfill:empty-scan-marker";
const EMPTY_SCAN_BACKOFF_MS = 2 * 60 * 60 * 1000; // 2小時 -- 遠短於其他job的6/20小時，因為這個候選集合會隨著其他core-universe變動而變化

export async function GET(request: Request) {
  if (!isAuthorizedCron(request)) return unauthorizedCron();
  const started = Date.now();
  const writeEnabled = isStockYahooProfileBackfillWriteEnabled();
  const before = await readCheckpoint(CHECKPOINT_KEY);
  const runKey = `cloud-stock-yahoo-profile-backfill:${new Date().toISOString().slice(0, 13)}`;
  const { runId, skipped } = await beginRun({ jobName: JOB, provider: PROVIDER, runKey, universeCount: 0, batchSize: BATCH_SIZE, checkpointBefore: before });
  if (skipped) return Response.json({ ok: true, job: JOB, skipped: true, runKey });

  const emptyScanMarker = await readCheckpoint(EMPTY_SCAN_CHECKPOINT_KEY);
  if (
    emptyScanMarker?.lastSymbol === "EMPTY" &&
    emptyScanMarker.updatedAt &&
    Date.now() - new Date(emptyScanMarker.updatedAt).getTime() < EMPTY_SCAN_BACKOFF_MS
  ) {
    await finishRun(runId, JOB, PROVIDER, started, {
      status: "SKIPPED", attempted: 0, completed: 0, inserted: 0, updated: 0, failed: 0,
      retryableFailures: 0, checkpointAfter: before,
      details: { reason: "BACKOFF_NO_CANDIDATES_SINCE_LAST_EMPTY_SCAN", emptyScanMarkerUpdatedAt: emptyScanMarker.updatedAt },
    });
    return Response.json({ ok: true, job: JOB, skipped: true, reason: "BACKOFF_NO_CANDIDATES_SINCE_LAST_EMPTY_SCAN", runKey, emptyScanMarkerUpdatedAt: emptyScanMarker.updatedAt });
  }

  const stats = newRateStats();
  let cursor = before?.lastSymbol ?? null;
  let attempted = 0, succeeded = 0, written = 0, failed = 0, stoppedEarly: string | null = null;
  const failureReasons: Record<string, number> = {};

  let exhaustedUniverse = false;
  try {
    while (Date.now() - started < TIME_BUDGET_MS && !stoppedEarly) {
      const batch = await findStocksMissingYahooProfile(BATCH_SIZE, cursor);
      if (batch.length === 0) {
        // 2026-10-26（重開機後發現、已修正）: 游標只往前走、沒有回頭邏輯，導致任何在某一批
        // 失敗（NO_LONG_NAME/OTHER，沒有寫入yahoo_long_name）但不是401/403/429的股票，一旦
        // 游標移到它後面，就永遠不會再被這支cron碰到——8,132檔卡在7,857檔不動，卡住的就是這
        // 275檔。跟cloud-global-stock-price-sync同一套處理：遊標跑到清單尾端就繞回開頭，讓
        // 還缺資料（yahoo_long_name仍是NULL）的股票下一輪能重新被選到。
        if (cursor === null) break; // 真的沒有任何符合條件的股票
        cursor = null;
        exhaustedUniverse = true;
        continue;
      }
      for (const stock of batch) {
        if (Date.now() - started >= TIME_BUDGET_MS) break;
        attempted++;
        const result = await backfillOneStockProfile(stock, writeEnabled, stats);
        if (result.ok) { succeeded++; if (result.written) written++; else if (result.failureReason) failureReasons[result.failureReason] = (failureReasons[result.failureReason] ?? 0) + 1; }
        else {
          failed++;
          failureReasons[result.failureReason ?? "UNKNOWN"] = (failureReasons[result.failureReason ?? "UNKNOWN"] ?? 0) + 1;
          if (result.failureReason?.includes("401") || result.failureReason?.includes("403") || result.failureReason?.includes("429") || result.failureReason === "AUTH_401" || result.failureReason === "AUTH_403" || result.failureReason === "RATE_429") {
            stoppedEarly = result.failureReason;
            cursor = stock.ticker;
            break;
          }
        }
        cursor = stock.ticker;
        await sleep(PACE_MS);
      }
    }

    const after = { lastSymbol: cursor, processed: (before?.processed ?? 0) + attempted, succeeded: (before?.succeeded ?? 0) + succeeded, failed: (before?.failed ?? 0) + failed, updatedAt: new Date().toISOString() };
    await writeCheckpoint(JOB, CHECKPOINT_KEY, runId, after);
    // attempted===0 means findStocksMissingYahooProfile() genuinely found nothing this run (not a
    // pacing/time-budget artifact) -- mark the empty-scan backoff window so the next ~EMPTY_SCAN_BACKOFF_MS
    // worth of 5-minute cron ticks skip the query entirely instead of re-running the same join for
    // nothing. Any run that DOES find candidates clears the marker immediately.
    await writeCheckpoint(JOB, EMPTY_SCAN_CHECKPOINT_KEY, runId, {
      lastSymbol: attempted === 0 ? "EMPTY" : null,
      processed: 0, succeeded: 0, failed: 0,
    });

    const status: "FAILED" | "PARTIAL" | "SKIPPED" | "COMPLETED" =
      attempted === 0 ? "SKIPPED"
      : failed === attempted ? "FAILED"
      : failed > 0 ? "PARTIAL"
      : "COMPLETED";
    await finishRun(runId, JOB, PROVIDER, started, {
      status, attempted, completed: succeeded, inserted: written, updated: 0, failed,
      retryableFailures: failed, checkpointAfter: after,
      error: failed ? JSON.stringify(failureReasons) : null,
      details: { writeEnabled, rateStats: stats, failureReasons, stoppedEarly, cursor: after.lastSymbol },
    });
    return Response.json({ ok: status !== "FAILED", job: JOB, writeEnabled, attempted, succeeded, written, failed, failureReasons, stoppedEarly, status, runtimeMs: Date.now() - started });
  } catch (e) {
    await finishRun(runId, JOB, PROVIDER, started, { status: "FAILED", attempted, completed: succeeded, inserted: written, updated: 0, failed: failed + 1, retryableFailures: 1, checkpointAfter: null, error: (e as Error).message });
    return Response.json({ ok: false, job: JOB, error: (e as Error).message }, { status: 500 });
  }
}
