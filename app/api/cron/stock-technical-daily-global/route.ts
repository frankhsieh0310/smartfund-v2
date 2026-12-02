// Daily incremental refresh for stock_technical, covering US + the 15 overseas markets that were
// never wired into any daily refresh (confirmed VERIFIED 2026-11-27: China A-shares alone had
// 7,359/7,363 active stocks, 99.9%, stuck since 2026-07~08 -- same root cause as the earlier
// TW/US gap: a market simply never got scheduled, not a data-source problem; stock_history for
// these markets is updated daily by tw-data-updater's own cron, confirmed separately).
//
// 2026-11-27（使用者核正，部署失敗後修正）：原本打算每個市場各一個vercel.json排程（15個），
// 但網站主機（Vercel）排程總數上限是100個，原本99個+15個=114個超過上限，部署失敗。改成
// 「單一排程，每次執行輪流處理下一個市場」——輪到哪個市場存在production_scheduler_checkpoints
// （checkpoint_key='stock-technical-daily-global:rotation'的last_symbol欄位）。
//
// US原本有自己獨立的stock-technical-daily-us排程，這次把它併進同一個輪轉清單、拿掉那個
// 獨立排程——省下的1個名額讓這支新的單一輪轉排程不會把總數推過100（含這次合併後，總數跟
// 合併前的99個一致，保留1個名額）。
//
// 2026-11-27（使用者第二次核正：併入US後輪轉清單共16個市場，但原本排程一天只開15次，必有
// 1個市場輪不到）：排程改成一天開18次（見vercel.json），≥16個市場，每個市場一天至少跑到
// 一次都有餘裕。
//
// 2026-11-27（使用者第三次核正：單一市場持續失敗會一直被重試，拖累其他15個市場完全停擺）：
// 「失敗不推進」改成「連續失敗最多重試2次（含第一次共3次），仍失敗才推進」——用既有的
// production_scheduler_failures表（job_id+stock_id為PK，這裡job_id固定是這支rotation的
// 名字、stock_id借用來存market代碼）記錄每個市場目前連續失敗了幾次、最近一次錯誤原因：
//   - 這次處理沒有丟例外（包含reachedEnd=false的正常「待補量太大沒跑完」）：清掉這個市場的
//     失敗紀錄（連續失敗streak歸零）、正常推進到下一個市場。
//   - 這次整批丟例外：記錄失敗次數+1跟錯誤原因；次數<3時不推進（下次(同一天內)重試同一個
//     市場）；次數=3時仍然推進到下一個市場（不讓單一市場永遠卡住其他15個），失敗紀錄照樣
//     留著供人工查看／每日健康報告讀取（見lib/daily-health-report/checks.ts的
//     checkStockTechnicalMarketFailureStreak，那邊是另一套「連續幾天都失敗」的日粒度檢查，
//     跟這裡「同一次rotation最多重試3次」的次粒度檢查是兩件獨立的事，互不取代）。
//     注意：如果這個市場下一輪再失敗，次數會從目前的3繼續往上累加（不會自動歸零重新給3次
//     機會）——對一個持續壞掉的資料來源，這代表之後每次輪到它都只會嘗試1次就讓出位置給其他
//     市場，不會重複浪費3次嘗試的時間預算，比「每次都重新給3次機會」更能保護其他15個市場。
import { isAuthorizedCron, unauthorizedCron } from "@/lib/cron/authorize";
import { beginRun, finishRun } from "@/lib/cloud-ingestion/runContext";
import { findStaleGlobalStocks, refreshStockTechnical, GLOBAL_TECHNICAL_MARKETS } from "@/lib/cron/stockTechnicalDaily";
import { pickNextMarket, decideRotationOutcome } from "@/lib/cron/stockTechnicalRotation";
import { isStockTechnicalSyncWriteEnabledGlobal } from "@/lib/cron/stockTechnicalWriteGate";
import { inForbiddenWindowTaipei } from "@/lib/data-platform/web/stockYahooHkProfile";
import { prisma } from "@/lib/prisma";

export const runtime = "nodejs";
export const maxDuration = 280;
export const dynamic = "force-dynamic";

const BATCH_SIZE = 100;
const TIME_BUDGET_MS = 250_000;
const ROTATION_CHECKPOINT_KEY = "stock-technical-daily-global:rotation";
const ROTATION_FAILURE_JOB_ID = "STOCK_TECHNICAL_DAILY_GLOBAL_ROTATION";

/** Computes which market this invocation should process, without persisting anything yet:
 * the market right after the last one that FINISHED (see commitRotationAdvance below). If the
 * previous invocation failed and hadn't yet used up its retry budget, last_symbol was never
 * advanced past it, so this peek naturally returns that same market again. Pure selection logic
 * lives in lib/cron/stockTechnicalRotation.ts (pickNextMarket) -- this just supplies the DB read. */
async function peekNextMarket(): Promise<string> {
  const markets = Object.keys(GLOBAL_TECHNICAL_MARKETS);
  const rows = await prisma.$queryRawUnsafe<{ last_symbol: string | null }[]>(
    `SELECT last_symbol FROM production_scheduler_checkpoints WHERE checkpoint_key = $1 LIMIT 1`,
    ROTATION_CHECKPOINT_KEY,
  );
  const last = rows[0]?.last_symbol ?? null;
  return pickNextMarket(markets, last);
}

/** Reads this market's current consecutive-failure count (0 if none on record). */
async function readMarketFailureCount(market: string): Promise<number> {
  const rows = await prisma.$queryRawUnsafe<{ attempts: number }[]>(
    `SELECT attempts FROM production_scheduler_failures WHERE job_id = $1 AND stock_id = $2`,
    ROTATION_FAILURE_JOB_ID, market,
  );
  return rows[0]?.attempts ?? 0;
}

/** Persists `market` as the new "last completed" market so the NEXT invocation moves on to the
 * one after it -- called either after a clean success, or after exhausting the retry budget. */
async function commitRotationAdvance(market: string): Promise<void> {
  await prisma.$executeRawUnsafe(
    `INSERT INTO production_scheduler_checkpoints
       (checkpoint_key, job_id, run_id, last_symbol, processed, succeeded, failed, started_at, updated_at, run_type)
     VALUES ($1, $2, $3, $4, 0, 0, 0, now(), now(), 'ROLLING')
     ON CONFLICT (checkpoint_key) DO UPDATE SET last_symbol = EXCLUDED.last_symbol, updated_at = now()`,
    ROTATION_CHECKPOINT_KEY, ROTATION_FAILURE_JOB_ID, "cron", market,
  );
}

/** Persists this market's consecutive-failure counter (already computed by
 * decideRotationOutcome) and the failure reason. */
async function persistMarketFailure(market: string, attempts: number, reason: string): Promise<void> {
  await prisma.$executeRawUnsafe(
    `INSERT INTO production_scheduler_failures (job_id, stock_id, symbol, attempts, last_error, last_attempted_at)
     VALUES ($1, $2, $2, $3, $4, now())
     ON CONFLICT (job_id, stock_id) DO UPDATE SET
       attempts = EXCLUDED.attempts, last_error = EXCLUDED.last_error, last_attempted_at = now()`,
    ROTATION_FAILURE_JOB_ID, market, attempts, reason.slice(0, 2000),
  );
}

/** Clears this market's consecutive-failure streak after a clean (non-throwing) run. */
async function clearMarketFailureStreak(market: string): Promise<void> {
  await prisma.$executeRawUnsafe(
    `DELETE FROM production_scheduler_failures WHERE job_id = $1 AND stock_id = $2`,
    ROTATION_FAILURE_JOB_ID, market,
  );
}

export async function GET(request: Request) {
  if (!isAuthorizedCron(request)) return unauthorizedCron();

  // market query param仍保留，供手動測試/補跑單一市場用；排程本身(vercel.json)不帶這個
  // 參數，一律走輪轉。手動指定時不影響輪轉checkpoint跟失敗重試計數（不peek、不commit、
  // 不記錄/清除失敗次數）。
  const marketOverride = new URL(request.url).searchParams.get("market")?.trim().toUpperCase();
  if (marketOverride && !GLOBAL_TECHNICAL_MARKETS[marketOverride]) {
    return Response.json({ ok: false, error: "UNKNOWN_MARKET", market: marketOverride, supported: Object.keys(GLOBAL_TECHNICAL_MARKETS) }, { status: 400 });
  }
  const isRotation = !marketOverride;
  const market = marketOverride ?? (await peekNextMarket());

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
          const r = await refreshStockTechnical(s.id, s.latestTechnicalDate, writeEnabled, s.needsColumnBackfill);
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
    // 這裡能跑到(沒有丟例外)就算這個市場這次「有處理到」，即使reachedEnd=false(待補量太大
    // 沒跑完)也要推進輪轉、清掉失敗streak——那不是失敗，是正常的「下次繼續」。
    if (isRotation) {
      await commitRotationAdvance(market);
      await clearMarketFailureStreak(market);
    }
    await finishRun(runId, JOB, "INTERNAL_COMPUTE", started, {
      status: failed.length > 0 && totalWritten === 0 ? "PARTIAL" : "COMPLETED",
      attempted: totalChecked, completed: totalStale, inserted: totalWritten, updated: 0,
      failed: failed.length, retryableFailures: failed.length, checkpointAfter: null,
      details: { market, writeEnabled, cursor, reachedEnd },
    });
    return Response.json({ ok: true, task: "stock-technical-daily-global", market, writeEnabled, totalChecked, totalStale, totalWritten, failed, cursor, reachedEnd });
  } catch (e) {
    const reason = (e as Error).message;
    let consecutiveAttempts = 1;
    let advancedAfterGivingUp = false;
    if (isRotation) {
      const previousFailures = await readMarketFailureCount(market);
      const outcome = decideRotationOutcome(false, previousFailures);
      consecutiveAttempts = outcome.consecutiveFailures;
      await persistMarketFailure(market, consecutiveAttempts, reason);
      if (outcome.shouldAdvance) {
        // 連續失敗已達上限（第一次+2次重試）——不再重試同一個市場，推進到下一個，不讓它
        // 繼續卡住其他15個市場。失敗紀錄本身保留(production_scheduler_failures)，供人工
        // 查看／每日健康報告的checkStockTechnicalMarketFailureStreak讀取。
        await commitRotationAdvance(market);
        advancedAfterGivingUp = true;
      }
      // 還沒到上限：故意不呼叫commitRotationAdvance，下一次(同一天內)輪轉重新peek會算出
      // 同一個market，優先重試。
    }
    await finishRun(runId, JOB, "INTERNAL_COMPUTE", started, { status: "FAILED", attempted: totalChecked, completed: 0, inserted: totalWritten, updated: 0, failed: 1, retryableFailures: 1, checkpointAfter: null, error: reason, details: { market, consecutiveAttempts, advancedAfterGivingUp } });
    return Response.json({ ok: false, task: "stock-technical-daily-global", market, error: reason, consecutiveAttempts, advancedAfterGivingUp }, { status: 500 });
  }
}
