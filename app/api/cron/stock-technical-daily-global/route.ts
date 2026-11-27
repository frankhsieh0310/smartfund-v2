// Daily incremental refresh for stock_technical, covering US + the 15 overseas markets that were
// never wired into any daily refresh (confirmed VERIFIED 2026-11-27: China A-shares alone had
// 7,359/7,363 active stocks, 99.9%, stuck since 2026-07~08 -- same root cause as the earlier
// TW/US gap: a market simply never got scheduled, not a data-source problem; stock_history for
// these markets is updated daily by tw-data-updater's own cron, confirmed separately).
//
// 2026-11-27（使用者核正，部署失敗後修正）：原本打算每個市場各一個vercel.json排程（15個），
// 但網站主機（Vercel）排程總數上限是100個，原本99個+15個=114個超過上限，部署失敗。改成
// 「單一排程，每次執行輪流處理下一個市場」——輪到哪個市場存在production_scheduler_checkpoints
// （checkpoint_key='stock-technical-daily-global:rotation'的last_symbol欄位），每次呼叫先
// 讀目前輪到誰，立刻往後推進一位再處理（不是處理完才推進）：這樣即使某個市場這次處理失敗/
// 逾時，下次還是會往下一個市場走，不會卡死在同一個市場重試，確保「一天內15個市場都至少跑
// 一次」這個目標不會被單一市場的問題擋住。
//
// 排程本身（見vercel.json）固定在UTC 06:00-08:48、每12分鐘一次、平日執行，剛好15次/天，
// 跟輪轉清單16個市場（US+15個海外市場）的週期錯開1天完成一輪不影響——重點是這個時間窗
// 本來就是原本15個個別排程使用的時段（確認過是這些市場全部收盤、資料也更新完畢之後），
// 所以輪轉排程不管轮到哪個市場，執行時機都符合「市場收盤後、資料已更新後」這個前提。
//
// US原本有自己獨立的stock-technical-daily-us排程，這次把它併進同一個輪轉清單、拿掉那個
// 獨立排程——省下的1個名額讓這支新的單一輪轉排程不會把總數推過100（含這次合併後，總數跟
// 合併前的99個一致，保留1個名額）。
import { isAuthorizedCron, unauthorizedCron } from "@/lib/cron/authorize";
import { beginRun, finishRun } from "@/lib/cloud-ingestion/runContext";
import { findStaleGlobalStocks, refreshStockTechnical, GLOBAL_TECHNICAL_MARKETS } from "@/lib/cron/stockTechnicalDaily";
import { isStockTechnicalSyncWriteEnabledGlobal } from "@/lib/cron/stockTechnicalWriteGate";
import { inForbiddenWindowTaipei } from "@/lib/data-platform/web/stockYahooHkProfile";
import { prisma } from "@/lib/prisma";

export const runtime = "nodejs";
export const maxDuration = 280;
export const dynamic = "force-dynamic";

const BATCH_SIZE = 100;
const TIME_BUDGET_MS = 250_000;
const ROTATION_CHECKPOINT_KEY = "stock-technical-daily-global:rotation";

/** Reads which market was processed last, advances to the next one in GLOBAL_TECHNICAL_MARKETS'
 * key order (wrapping around), and persists that advancement immediately -- so a failure or
 * timeout processing this market never blocks the rotation from reaching every other market. */
async function advanceRotation(): Promise<string> {
  const markets = Object.keys(GLOBAL_TECHNICAL_MARKETS);
  const rows = await prisma.$queryRawUnsafe<{ last_symbol: string | null }[]>(
    `SELECT last_symbol FROM production_scheduler_checkpoints WHERE checkpoint_key = $1 LIMIT 1`,
    ROTATION_CHECKPOINT_KEY,
  );
  const last = rows[0]?.last_symbol ?? null;
  const lastIdx = last ? markets.indexOf(last) : -1;
  const next = markets[(lastIdx + 1) % markets.length];
  await prisma.$executeRawUnsafe(
    `INSERT INTO production_scheduler_checkpoints
       (checkpoint_key, job_id, run_id, last_symbol, processed, succeeded, failed, started_at, updated_at, run_type)
     VALUES ($1, $2, $3, $4, 0, 0, 0, now(), now(), 'ROLLING')
     ON CONFLICT (checkpoint_key) DO UPDATE SET last_symbol = EXCLUDED.last_symbol, updated_at = now()`,
    ROTATION_CHECKPOINT_KEY, "STOCK_TECHNICAL_DAILY_GLOBAL_ROTATION", "cron", next,
  );
  return next;
}

export async function GET(request: Request) {
  if (!isAuthorizedCron(request)) return unauthorizedCron();

  // market query param仍保留，供手動測試/補跑單一市場用；排程本身(vercel.json)不帶這個
  // 參數，一律走輪轉。
  const marketOverride = new URL(request.url).searchParams.get("market")?.trim().toUpperCase();
  if (marketOverride && !GLOBAL_TECHNICAL_MARKETS[marketOverride]) {
    return Response.json({ ok: false, error: "UNKNOWN_MARKET", market: marketOverride, supported: Object.keys(GLOBAL_TECHNICAL_MARKETS) }, { status: 400 });
  }
  const market = marketOverride ?? (await advanceRotation());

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
