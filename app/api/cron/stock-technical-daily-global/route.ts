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
// 失敗/逾時市場的重試優先權：checkpoint的last_symbol代表「上次成功完成（或至少沒有整批
// 丟例外）的市場」，只有成功結束（try區塊沒有丟例外）才會把last_symbol推進到這次處理的
// 市場；一旦這次處理整批丟例外（視為失敗/逾時），不推進checkpoint，下一次（同一天內，
// 約11分鐘後）會重新算出「同一個market」再試一次，不用等輪轉繞完一圈才回來——同一天18次
// 執行裡的任何一次，都可能被用來重試前一次失敗的市場，不會被平均分攤掉其他市場的機會
// （因為正常成功的市場下一次就會推進到下一個，只有失敗的市場才會佔用額外一次）。
// 注意：「reachedEnd=false但沒有任何單檔丟例外」(例如中國A股這種待補數量太大、單次
// 250秒時間預算內跑不完)是正常情況、不是失敗，這種狀況視為「這次成功處理了一部分」，
// 一樣會推進到下一個市場，不會讓待補量特別大的市場卡住整個輪轉。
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

/** Computes which market this invocation should process, without persisting anything yet:
 * the market right after the last one that FINISHED (see commitRotationAdvance below). If the
 * previous invocation failed/timed out, last_symbol was never advanced past it, so this peek
 * naturally returns that same market again -- giving it priority retry on the very next
 * invocation instead of waiting for the rotation to wrap all the way back around. */
async function peekNextMarket(): Promise<string> {
  const markets = Object.keys(GLOBAL_TECHNICAL_MARKETS);
  const rows = await prisma.$queryRawUnsafe<{ last_symbol: string | null }[]>(
    `SELECT last_symbol FROM production_scheduler_checkpoints WHERE checkpoint_key = $1 LIMIT 1`,
    ROTATION_CHECKPOINT_KEY,
  );
  const last = rows[0]?.last_symbol ?? null;
  const lastIdx = last ? markets.indexOf(last) : -1;
  return markets[(lastIdx + 1) % markets.length];
}

/** Only called after this invocation's market finished without throwing -- persists it as the
 * new "last completed" market so the NEXT invocation moves on to the one after it. */
async function commitRotationAdvance(market: string): Promise<void> {
  await prisma.$executeRawUnsafe(
    `INSERT INTO production_scheduler_checkpoints
       (checkpoint_key, job_id, run_id, last_symbol, processed, succeeded, failed, started_at, updated_at, run_type)
     VALUES ($1, $2, $3, $4, 0, 0, 0, now(), now(), 'ROLLING')
     ON CONFLICT (checkpoint_key) DO UPDATE SET last_symbol = EXCLUDED.last_symbol, updated_at = now()`,
    ROTATION_CHECKPOINT_KEY, "STOCK_TECHNICAL_DAILY_GLOBAL_ROTATION", "cron", market,
  );
}

export async function GET(request: Request) {
  if (!isAuthorizedCron(request)) return unauthorizedCron();

  // market query param仍保留，供手動測試/補跑單一市場用；排程本身(vercel.json)不帶這個
  // 參數，一律走輪轉。手動指定時不影響輪轉checkpoint（不peek、不commit）。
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
    // 這裡能跑到(沒有丟例外)就算這個市場這次「有處理到」，即使reachedEnd=false(待補量太大
    // 沒跑完)也要推進輪轉——那不是失敗，是正常的「下次繼續」，不能讓它卡住其他15個市場。
    if (isRotation) await commitRotationAdvance(market);
    await finishRun(runId, JOB, "INTERNAL_COMPUTE", started, {
      status: failed.length > 0 && totalWritten === 0 ? "PARTIAL" : "COMPLETED",
      attempted: totalChecked, completed: totalStale, inserted: totalWritten, updated: 0,
      failed: failed.length, retryableFailures: failed.length, checkpointAfter: null,
      details: { market, writeEnabled, cursor, reachedEnd },
    });
    return Response.json({ ok: true, task: "stock-technical-daily-global", market, writeEnabled, totalChecked, totalStale, totalWritten, failed, cursor, reachedEnd });
  } catch (e) {
    // 整批丟例外＝這個市場這次失敗/逾時——故意不推進checkpoint，讓下一次(同一天內)輪轉
    // 重新選到同一個市場優先重試，不用等繞完一圈才回來。
    await finishRun(runId, JOB, "INTERNAL_COMPUTE", started, { status: "FAILED", attempted: totalChecked, completed: 0, inserted: totalWritten, updated: 0, failed: 1, retryableFailures: 1, checkpointAfter: null, error: (e as Error).message });
    return Response.json({ ok: false, task: "stock-technical-daily-global", market, error: (e as Error).message }, { status: 500 });
  }
}
