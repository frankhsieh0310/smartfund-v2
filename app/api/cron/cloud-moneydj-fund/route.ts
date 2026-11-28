// Cloud MoneyDJ fund worker — bounded, idempotent, resumable via DB checkpoint.
//
// Reuses the MoneyDJ disclosure contract from
// scripts/data/global-fund/run-fund-moneydj-disclosure.ts (see lib/cloud-ingestion/moneydjFundDisclosure.ts).
// No scraper logic is duplicated beyond that single-page parse contract; the DB write path,
// conflict target and advisory lock are identical to the existing local job.
//
// Trigger: GitHub Actions schedule (:02/:22/:37/:52, repo secret SMARTFUND_CRON_SECRET) AND Vercel's
// native cron (vercel.json, */20 * * * *, auto-sends Bearer $CRON_SECRET) -- both call the same public
// GET with `Authorization: Bearer <CRON_SECRET>`, and both are expected/intentional: run_key is a
// 15-minute bucket (see quarterHourBucketKey below), not per-trigger-source, so whichever of the two
// mechanisms lands first in a given 15-minute window does the real work and the other is a safe no-op.
// One invocation: read ROLLING checkpoint -> next <=BATCH MASTER-FUND portfolios (one representative
// share class per verified master_fund_id, standalone funds unaffected) -> fetch MoneyDJ -> compare
// 資料月份 -> only-newer write -> advance checkpoint -> run log -> return.
// 403/429 => bounded backoff, mark PARTIAL, stop early, never clear existing data. No loop.
//
// MASTER_FUND_DEDUP: implemented 2026-10-08 — see nextCodes()/freshnessCutoffDate() below.

import { isAuthorizedCron, unauthorizedCron } from "@/lib/cron/authorize";
import { prisma } from "@/lib/prisma";
import {
  fetchMoneydjDisclosure,
  MoneydjHttpError,
  MoneydjHoldingsNameOnlyError,
  persistMoneydjDisclosure,
  persistMoneydjDisclosureBatch,
  persistNameOnlyHoldings,
  MONEYDJ_SOURCE,
} from "@/lib/cloud-ingestion/moneydjFundDisclosure";
import { isMoneydjFundBatchRefreshEnabled, moneydjFundBatchRefreshInnerSize } from "@/lib/cron/moneydjFundBatchRefreshGate";
import {
  beginRun,
  finishRun,
  readCheckpoint,
  writeCheckpoint,
  type CheckpointRow,
} from "@/lib/cloud-ingestion/runContext";
import { nextMappingCandidates, searchMoneydjByName, pickUniqueExactMatch, MoneydjSearchRateLimitedError } from "@/lib/cloud-ingestion/moneydjMappingBackfill";
import { isMoneydjMappingBackfillWriteEnabled } from "@/lib/cron/moneydjMappingBackfillWriteGate";

export const runtime = "nodejs";
export const maxDuration = 300;
export const dynamic = "force-dynamic";

const JOB = "CLOUD_MONEYDJ_FUND";
const PROVIDER = "MONEYDJ";
const CHECKPOINT_KEY = "cloud-moneydj-fund:ROLLING";
// 2026-10-31（使用者核准，429降頻+冷卻期）: VERIFIED過去24小時95次執行有59次(62.1%)撞到
// HTTP_429——幾乎每次一打就撞。改成撞到429之後記下時間，接下來COOLDOWN_HOURS內整支route（含
// 下面的探測/backfill步驟）直接skip、不發任何請求，給MoneyDJ真正冷卻。
const COOLDOWN_CHECKPOINT_KEY = "cloud-moneydj-fund:cooldown-until";
const COOLDOWN_HOURS = 6;
// 2026-10-08: confirmed in Production that no CLOUD_MONEYDJ_FUND run has EVER reached COMPLETED —
// every invocation is left permanently IN_PROGRESS with attempted=0, because run stats are only
// written once by finishRun() at the very end of the loop (same gap as the cloud-etf-price hang
// fixed in d800f8097), and a 200-fund batch cannot reliably finish inside maxDuration=300s: the
// nextCodes() lookup alone measured ~12.5s, leaving an unrealistic per-item budget for 200 real
// MoneyDJ fetch+parse+persist calls (each already individually timeout-protected at 30s). Lowered
// to a batch size this window can realistically complete start-to-finish; no change to the fetch,
// parse, persist, checkpoint or backoff logic itself.
// Task X11 (round-6 daily-completion audit): raised to the already-proven-safe ceiling (MAX_BATCH)
// -- at the old DEFAULT_BATCH=50, hourly x 24/day = 1,200/day against a ~5,633-fund candidate pool
// (fund_mappings WHERE moneydj_code IS NOT NULL) took ~5 days for one full cursor pass. At 80,
// hourly x 24/day = 1,920/day, ~3 days per pass -- still not same-day, but the cursor itself still
// wraps and wasn't newly broken. Going further would mean either exceeding this route's own
// empirically-proven 300s-maxDuration safe batch ceiling (see the 2026-10-08 comment above) or
// increasing the GitHub Actions schedule frequency, which raises MoneyDJ scrape volume -- left as a
// flagged tradeoff rather than silently cranking it up, per the standing anti-scraping-abuse rule.
// 2026-10-31（使用者核准，429降頻）: VERIFIED過去24小時96輪裡62輪(65%)出現HTTP_429——
// 1500ms/筆仍打太快。批次減半、間隔拉長到3000ms：40筆 x 3000ms = 最多120s，仍在
// TIME_BUDGET_MS=240_000預算內。目標429降到0；遇到429的既有行為不變（backoffStop，整輪停止、
// 不重試，見runMoneydjBatch/runMoneydjBatchGrouped的backoffStop分支）。
// 2026-10-31（使用者核准，429降頻）: VERIFIED過去24小時62.1%的執行撞到429（幾乎每次第一個
// 請求就撞），單純再降batch/delay幫助有限（backoffStop本來就在第一筆就觸發）——真正的槓桿是
// 降低整天的cron次數（見vercel.json schedule改動）跟429後的冷卻期。這裡仍把batch/delay也降低，
// 當冷卻期結束後重新開始嘗試時更保守。
const DEFAULT_BATCH = 20;
const MAX_BATCH = 20;
const FRESH_DAYS = 25; // matches the local disclosure worker's re-fetch guard
// 2026-10-08: the real fix for "every run stuck IN_PROGRESS" is a time budget, not just a smaller
// batch cap — a smaller batch only lowers the odds of running out of time, it doesn't guarantee a
// checkpoint gets written before Vercel's hard maxDuration kill. Same margin convention as
// yahoo-etf-full-sweep (TIME_BUDGET_MS well under maxDuration=300s so a checkpoint write always
// happens). Not a maxDuration increase — maxDuration stays 300.
// 2026-10-31（VERIFIED，自己造成的bug修正附帶調整）: 從240_000降到210_000，替上面新加的
// search probe(≤20s)+mapping backfill(≤30s)讓出安全margin，三者相加(210+20+30=260s)
// 仍在這支route maxDuration=300s之內，留40s給函式呼叫本身的額外開銷。
// 2026-11-02（使用者核准，STALE_RUN_REAPED事故修正）: 11/1 16:01、22:01兩次執行仍然整支route
// 跑到被Vercel maxDuration=300s強制終止、卡成IN_PROGRESS，隔天健康報告才被reapStaleRunningRuns()
// 收割成FAILED——10/31那次調整後margin理論上還有40s，但holdings page probe（10/31另外加的
// 第三支一次性探測，當時沒算進上面260s的加總）、以及main loop本身個別請求的20s fetch timeout
// 疊加variance，顯然還是偶爾把實際耗時推過300s。還沒有Vercel執行紀錄可以抓到真正撞牆的那一步
// （probe都是COMPLETED、沒有卡住的證據），所以先用更保守的margin降低踩線機率，不是宣稱已經
// 根治：210_000降到170_000。
// 2026-11-02（使用者核准）: search probe、holdings page probe這兩支一次性探測已經整支從這支
// route移除（見上面GET()開頭的註解），不再佔用任何時間，只剩mapping backfill(≤30s)+main loop
// (170s)+函式呼叫開銷，最長170+30=200s，距maxDuration=300s還有100s margin，比移除前(80s)更寬裕。
// 仍然維持170_000不另外調高——這次目的是加大安全邊際、不是加大吞吐量，吞吐量不是這輪的訴求。
const TIME_BUDGET_MS = 170_000;
// 2026-10-29（使用者核准，43%永久失敗率根因修正）: 原本兩個批次迴圈在「成功」的請求之間完全沒有
// 延遲——只有撞到403/429後才sleep(2_000)並結束整批，正常請求是逐筆打完就馬上打下一筆。
// VERIFIED production_scheduler_runs累積43%的HTTP_429失敗率，是我們自己打太快觸發MoneyDJ的
// 限流，不是對方外部延遲，使用者核准定案：改成每一筆請求（成功或失敗）之間都插入這個延遲。
// 1500ms/筆 x 最多80筆 = 最多120s，仍在TIME_BUDGET_MS=240_000的預算內，不會讓checkpoint寫不進去。
const PER_ITEM_DELAY_MS = 4_000;

// 2026-10-19: hourBucketKey() (lib/cloud-ingestion/runContext.ts) dedups run_key per CALENDAR HOUR,
// shared by 9 other cron routes that genuinely want "at most once per hour" semantics. This route no
// longer does — the daily-completion fix now fires GitHub Actions 4x/hour (:02/:22/:37/:52) plus
// Vercel's native */20 cron (:00/:20/:40), specifically so this job gets more real attempts per day.
// Under hourBucketKey, every one of those extra triggers within the same hour would hit the same
// run_key and be skipped ("run_key already present this hour") the instant the hour's first trigger
// succeeds -- making the added trigger frequency a no-op for actual throughput. quarterHourBucketKey
// buckets by 15-minute window instead (:00/:15/:30/:45), giving up to 4 distinct, independently-
// dedup'd run_key slots per hour. A single run takes ~243-250s (TIME_BUDGET_MS=240_000 + response
// overhead), comfortably inside one 900s-wide bucket with no risk of spilling into the next bucket's
// window. Scoped to this route only -- NOT a change to the shared hourBucketKey used by the other 9
// routes, which still want hourly dedup.
function quarterHourBucketKey(prefix: string, now = new Date()): string {
  const hourPrefix = now.toISOString().slice(0, 13); // e.g. 2026-10-19T05
  const quarter = String(Math.floor(now.getUTCMinutes() / 15) * 15).padStart(2, "0"); // 00/15/30/45
  return `${prefix}:${hourPrefix}:${quarter}`;
}

// portfolioKey = fund_share_classes.master_fund_id when that mapping is verifiable (an actual row
// links this fund to a master), otherwise the fund's own id — i.e. the SAME master-fund identity
// already established and tested in f48d8e25a/8b83d4a27, never a name-similarity guess made here.
// fundId stays the representative Yahoo/MoneyDJ-identified fund actually fetched for this portfolio.
type MappedFund = { fundId: string; moneydjCode: string; canonicalName: string; portfolioKey: string };

export type MoneydjBatchOutcome = {
  attempted: number;
  updatedFunds: number;
  rowsPersisted: number;
  failed: number;
  retryable: number;
  http403: number;
  http429: number;
  alreadyCurrent: number;
  backoffStop: boolean;
  timeBudgetStop: boolean;
  failures: Array<{ code: string; reason: string }>;
  lastId: string;
};

// Pure-ish loop (only effects are the two injected callbacks) extracted so the time-budget /
// per-item-checkpoint contract can be tested directly, without a live DB or network call: given a
// `now` that reports elapsed time past the budget partway through, and a `processOne` that resolves
// instantly, the test asserts onProgress fires after every reached item (not just once at the end)
// and the loop stops — with `lastId` pointing at the right resume point — exactly at the budget.
export async function runMoneydjBatch(
  codes: MappedFund[],
  opts: {
    cursor: string;
    startedMs: number;
    timeBudgetMs: number;
    perItemDelayMs?: number;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
    processOne: (fund: MappedFund) => Promise<{ rowsPersisted: number; isNewMonth: boolean }>;
    onProgress: (lastId: string, counters: { attempted: number; updatedFunds: number; failed: number }) => Promise<void>;
  },
): Promise<MoneydjBatchOutcome> {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  let attempted = 0;
  let updatedFunds = 0;
  let rowsPersisted = 0;
  let failed = 0;
  let retryable = 0;
  let http403 = 0;
  let http429 = 0;
  let alreadyCurrent = 0;
  let backoffStop = false;
  let timeBudgetStop = false;
  const failures: Array<{ code: string; reason: string }> = [];
  let lastId = opts.cursor;

  for (const fund of codes) {
    if (now() - opts.startedMs > opts.timeBudgetMs) {
      timeBudgetStop = true;
      break;
    }
    lastId = fund.portfolioKey; // cursor advances by master-fund portfolio, not by individual share class
    attempted++;
    try {
      const result = await opts.processOne(fund);
      rowsPersisted += result.rowsPersisted;
      if (result.isNewMonth) updatedFunds++;
      else alreadyCurrent++;
    } catch (error) {
      if (error instanceof MoneydjHttpError) {
        if (error.httpStatus === 403) http403++;
        else http429++;
        failed++;
        retryable++;
        failures.push({ code: fund.moneydjCode, reason: `HTTP_${error.httpStatus}` });
        await opts.onProgress(lastId, { attempted, updatedFunds, failed });
        // bounded backoff: one short pause, then stop the batch (no aggressive retry)
        await sleep(2_000);
        backoffStop = true;
        break;
      }
      failed++;
      const message = String(error).slice(0, 300);
      if (/READBACK_FAILED|SINGLE_WRITER_LOCKED/.test(message)) retryable++;
      failures.push({ code: fund.moneydjCode, reason: message });
    }
    // Progress checkpoint after every fund we reached, success or non-backoff failure alike — the
    // cursor only ever needs to mean "everything up to and including this id has been attempted."
    // This is what makes a fund already successfully processed safe from re-fetch/re-write even if
    // this invocation is hard-killed immediately after: onProgress, not the run's final return, is
    // what the next invocation's readCheckpoint() actually resumes from.
    await opts.onProgress(lastId, { attempted, updatedFunds, failed });
    if (opts.perItemDelayMs) await sleep(opts.perItemDelayMs);
  }

  return { attempted, updatedFunds, rowsPersisted, failed, retryable, http403, http429, alreadyCurrent, backoffStop, timeBudgetStop, failures, lastId };
}

// 2026-10-22（使用者核准，共用資料庫負載第二項）: 批次刷新版本——跟runMoneydjBatch共用同一套
// fetch/錯誤處理/time-budget/backoff邏輯，差別只在「抓到的disclosure先放進buffer，累積到
// innerBatchSize或遇到backoff/time-budget/迴圈結束才一次性呼叫persistBatch」，讓多檔的holdings
// 寫入包進同一個transaction（見persistMoneydjDisclosureBatch），減少refresh_reverse_products的
// 觸發次數。name-only揭露（fund_holdings_name_only）不受影響，持續逐檔立即寫入（那張表沒有
// holdings的trigger鏈問題）。
export async function runMoneydjBatchGrouped(
  codes: MappedFund[],
  opts: {
    cursor: string;
    startedMs: number;
    timeBudgetMs: number;
    innerBatchSize: number;
    perItemDelayMs?: number;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
    fetchOne: (fund: MappedFund) => Promise<{ disclosure: import("@/lib/cloud-ingestion/moneydjFundDisclosure").MoneydjDisclosure } | { nameOnly: { rowsPersisted: number } }>;
    persistBatch: (
      items: Array<{ fund: MappedFund; disclosure: import("@/lib/cloud-ingestion/moneydjFundDisclosure").MoneydjDisclosure }>,
    ) => Promise<Array<{ fundId: string; rowsPersisted: number; isNewMonth: boolean; readbackOk: boolean }>>;
    onProgress: (lastId: string, counters: { attempted: number; updatedFunds: number; failed: number }) => Promise<void>;
  },
): Promise<MoneydjBatchOutcome> {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  let attempted = 0, updatedFunds = 0, rowsPersisted = 0, failed = 0, retryable = 0;
  let http403 = 0, http429 = 0, alreadyCurrent = 0;
  let backoffStop = false, timeBudgetStop = false;
  const failures: Array<{ code: string; reason: string }> = [];
  let lastId = opts.cursor;
  let buffer: Array<{ fund: MappedFund; disclosure: import("@/lib/cloud-ingestion/moneydjFundDisclosure").MoneydjDisclosure }> = [];
  let bufferLastId = lastId;

  // 2026-11-02（VERIFIED，使用者核准，STALE_RUN_REAPED真根因修正）: 用`npx vercel logs`撈到11/1
  // 16:01、22:01兩次事故當下的執行紀錄——兩次都只有同一種log：
  // "Error: MONEYDJ_DISCLOSURE_READBACK_FAILED:<fundId>"，之後完全沒有任何後續log，正是這支
  // flush()函式原本的呼叫方式造成的：迴圈最後收尾的`await flush()`（下面迴圈外那一次）完全沒有
  // try/catch包住，persistBatch()裡任何一檔readback數量對不起來就會丟錯、直接讓整個
  // runMoneydjBatchGrouped()連同外層route的GET handler一起崩潰——beginRun()已經寫入的
  // IN_PROGRESS那一列永遠不會被finishRun()更新，卡住直到隔天健康報告的reapStaleRunningRuns()
  // 才收割成FAILED。改成flush()自己接住persistBatch()的例外：失敗時把這批buffer裡每一檔都計入
  // failed/failures（retryable，因為READBACK_FAILED符合既有的retryable正則），不拋出，讓main loop
  // 跟最後收尾都一定能正常寫checkpoint、呼叫finishRun——不管哪一檔讀回驗證失敗，整支route都要能
  // 正常結束。
  const flush = async () => {
    if (buffer.length === 0) return;
    const flushedBuffer = buffer;
    buffer = [];
    try {
      const results = await opts.persistBatch(flushedBuffer);
      const byFund = new Map(results.map((r) => [r.fundId, r]));
      for (const item of flushedBuffer) {
        const r = byFund.get(item.fund.fundId);
        if (!r) continue;
        // 2026-11-28（使用者核准修正，見moneydjFundDisclosure.ts同日註解）: persistBatch現在對
        // 整批每一檔都做完readback驗證、不再在第一檔不符時就throw整批失敗——這裡改成逐檔看
        // r.readbackOk，只有「這一檔自己」真的不符才算failed，batch裡其他檔正常算成功，不會再
        // 被同批裡別的基金的readback落差連坐。
        if (r.readbackOk) {
          rowsPersisted += r.rowsPersisted;
          if (r.isNewMonth) updatedFunds++;
          else alreadyCurrent++;
        } else {
          failed++;
          retryable++; // 跟既有READBACK_FAILED分類一致：暫時性落差，下次排程有機會自我痊癒
          failures.push({ code: item.fund.moneydjCode, reason: `MONEYDJ_DISCLOSURE_READBACK_FAILED:${item.fund.fundId}` });
        }
      }
    } catch (error) {
      const message = String(error).slice(0, 300);
      const retryableFlush = /READBACK_FAILED|SINGLE_WRITER_LOCKED/.test(message);
      for (const item of flushedBuffer) {
        failed++;
        if (retryableFlush) retryable++;
        failures.push({ code: item.fund.moneydjCode, reason: message });
      }
    }
    await opts.onProgress(bufferLastId, { attempted, updatedFunds, failed });
  };

  for (const fund of codes) {
    if (now() - opts.startedMs > opts.timeBudgetMs) { timeBudgetStop = true; break; }
    lastId = fund.portfolioKey;
    attempted++;
    try {
      const result = await opts.fetchOne(fund);
      if ("nameOnly" in result) {
        rowsPersisted += result.nameOnly.rowsPersisted;
        updatedFunds++; // 沿用原本把name-only disclosure算成已處理(isNewMonth=true)的慣例
      } else {
        buffer.push({ fund, disclosure: result.disclosure });
        bufferLastId = lastId;
        if (buffer.length >= opts.innerBatchSize) await flush();
      }
    } catch (error) {
      if (error instanceof MoneydjHttpError) {
        if (error.httpStatus === 403) http403++; else http429++;
        failed++; retryable++;
        failures.push({ code: fund.moneydjCode, reason: `HTTP_${error.httpStatus}` });
        await flush();
        await opts.onProgress(lastId, { attempted, updatedFunds, failed });
        await sleep(2_000);
        backoffStop = true;
        break;
      }
      failed++;
      const message = String(error).slice(0, 300);
      if (/READBACK_FAILED|SINGLE_WRITER_LOCKED/.test(message)) retryable++;
      failures.push({ code: fund.moneydjCode, reason: message });
    }
    await opts.onProgress(lastId, { attempted, updatedFunds, failed });
    if (opts.perItemDelayMs) await sleep(opts.perItemDelayMs);
  }
  await flush();

  return { attempted, updatedFunds, rowsPersisted, failed, retryable, http403, http429, alreadyCurrent, backoffStop, timeBudgetStop, failures, lastId };
}

// 2026-10-08: dedup by master fund. A master's share classes all disclose the SAME underlying
// portfolio (that's the whole point of f48d8e25a/8b83d4a27's master-fund model) — fetching and
// writing MoneyDJ holdings separately for every share class was pure waste, since
// lib/data-platform/reverseHoldings.ts already groups by master_fund_id at READ time and serves
// whichever share class actually has the data to all of them. The grouping key here is exactly
// fund_share_classes.master_fund_id — never a name-similarity guess — and a fund with no verified
// master mapping (no fund_share_classes row) is its own standalone portfolio, unchanged from before.
//
// Freshness cutoff: 每月8-15日 the official disclosure window is checked tightly — only this
// calendar month's data counts as fresh, forcing a re-check of anything still showing last month's
// filing. Outside that window the existing FRESH_DAYS rolling check remains as the 補查 backstop for
// funds that published late (so a fund that didn't have its report out by the 15th still gets
// picked up once FRESH_DAYS elapses, not forgotten).
export function freshnessCutoffDate(now: Date = new Date()): string {
  const taipeiMs = now.getTime() + 8 * 60 * 60 * 1000; // Asia/Taipei, no DST
  const t = new Date(taipeiMs);
  const day = t.getUTCDate();
  if (day >= 8 && day <= 15) {
    return new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), 1)).toISOString().slice(0, 10);
  }
  return new Date(now.getTime() - FRESH_DAYS * 86_400_000).toISOString().slice(0, 10);
}

async function nextCodes(cursor: string, batch: number): Promise<MappedFund[]> {
  return prisma.$queryRawUnsafe<MappedFund[]>(
    `WITH candidates AS (
       SELECT f.id AS fund_id, m.moneydj_code, f.name AS canonical_name,
              COALESCE(sc.master_fund_id, f.id) AS portfolio_key
         FROM fund_mappings m
         JOIN funds f ON f.id = m.fund_id
         LEFT JOIN fund_share_classes sc ON sc.fund_id = f.id
        WHERE m.moneydj_code IS NOT NULL
          -- 2026-10-19（使用者商品範圍規則，最高層）: 只更新「台灣買得到」的核心母體基金，
          -- 不再抓非核心基金的揭露持股（這也是 MONEYDJ_DISCLOSED_HOLDINGS_MISSING 健康報告
          -- 異常的主要來源——多數失敗的 fund_id 本身就不是核心母體）。
          AND f.id IN (SELECT asset_id FROM tw_purchasable_classification WHERE asset_type = 'FUND' AND status = 'APPROVED')
     ),
     fresh_portfolios AS (
       SELECT DISTINCT COALESCE(sc.master_fund_id, h.fund_id) AS portfolio_key
         FROM holdings h
         LEFT JOIN fund_share_classes sc ON sc.fund_id = h.fund_id
        WHERE h.asset_type = 'FUND' AND h.source = $2 AND h.as_of_date >= $3::date
     ),
     picked AS (
       SELECT DISTINCT ON (c.portfolio_key) c.fund_id, c.moneydj_code, c.canonical_name, c.portfolio_key
         FROM candidates c
        WHERE c.portfolio_key > $1
          AND c.portfolio_key NOT IN (SELECT portfolio_key FROM fresh_portfolios)
        ORDER BY c.portfolio_key, c.fund_id
     )
     SELECT fund_id AS "fundId", moneydj_code AS "moneydjCode", canonical_name AS "canonicalName",
            portfolio_key AS "portfolioKey"
       FROM picked
      ORDER BY portfolio_key
      LIMIT $4`,
    cursor,
    MONEYDJ_SOURCE,
    freshnessCutoffDate(),
    batch,
  );
}

// 2026-10-31（使用者核准，雲端除錯，一次性）: 本機被MoneyDJ封鎖，不准再從本機連線確認搜尋
//端點——只能從雲端這支既有排程的執行環境裡試打candidate端點一次，把狀態碼跟回應前2000字存進
// run log讓使用者看。只執行一次(用固定run_key擋住重複執行)，不寫入任何業務資料表。
async function setMoneydjCooldown(runId: string) {
  const cooldownUntil = new Date(Date.now() + COOLDOWN_HOURS * 60 * 60 * 1000);
  await writeCheckpoint(JOB, COOLDOWN_CHECKPOINT_KEY, runId, { lastSymbol: cooldownUntil.toISOString(), processed: 0, succeeded: 0, failed: 0 });
}

// 2026-11-02（使用者核准）: MONEYDJ_SEARCH_PROBE（v3已COMPLETED 2026-11-01 22:00，含
// scriptSrcs/apiUrlHints）跟MONEYDJ_HOLDINGS_PAGE_PROBE（v2已COMPLETED 2026-10-31）這兩支
// 一次性試查都已經拿到結果，從這支排程裡移除，縮短每次執行時間、替main loop挪出更多安全邊界
// （見下面TIME_BUDGET_MS旁的事故記錄）。runMoneydjSearchProbe/dumpMoneydjHoldingsPages的函式本身
// 留在lib/cloud-ingestion/，沒有刪除，只是這支route不再呼叫。

// 2026-10-31（使用者核准，MoneyDJ代碼配對backfill，寫入開關先關閉）: 併進這支既有排程，不新增
// cron。每次執行配對一批缺持股的基金（名稱精確比對、唯一候選才算MATCHED），寫入
// fund_mappings.moneydj_code——寫入後，上面既有的nextCodes()/主迴圈下次執行就會自然把它們納入
// 抓取範圍，不需要另外接一段「抓持股」的程式碼。
const MAPPING_BACKFILL_JOB = "MONEYDJ_MAPPING_BACKFILL";
const MAPPING_BACKFILL_BATCH = 20;
const MAPPING_BACKFILL_DELAY_MS = 3_000;
// 2026-10-31（VERIFIED，自己造成的bug修正）: 原本沒有時間預算，20筆候選每筆3秒間隔(最差60秒)跟
// 下面main loop的240秒疊加逼近這支route maxDuration=300秒——VERIFIED production造成2次
// IN_PROGRESS卡死(cloud-moneydj-fund:2026-10-31T11:00/11:15)。加一個硬性時間預算，超時立即停止
// （跟main loop一樣的time-budget-stop慣例），不等整批跑完。
const MAPPING_BACKFILL_TIME_BUDGET_MS = 30_000;
async function runMappingBackfillOnce() {
  const writeEnabled = isMoneydjMappingBackfillWriteEnabled();
  const runKey = `moneydj-mapping-backfill:${new Date().toISOString().slice(0, 13)}`;
  const { runId, skipped } = await beginRun({ jobName: MAPPING_BACKFILL_JOB, provider: "MONEYDJ", runKey, universeCount: 0, batchSize: MAPPING_BACKFILL_BATCH, checkpointBefore: null });
  if (skipped) return { skipped: true };
  const startedMs = Date.now();
  const checkpoint = await readCheckpoint("moneydj-mapping-backfill:cursor");
  const afterBaseCode = checkpoint?.lastSymbol ?? null;
  let candidates = await nextMappingCandidates(afterBaseCode, MAPPING_BACKFILL_BATCH);
  let wrapped = false;
  if (candidates.length === 0 && afterBaseCode !== null) {
    candidates = await nextMappingCandidates(null, MAPPING_BACKFILL_BATCH);
    wrapped = true;
  }
  let attempted = 0, matched = 0, lastBaseCode: string | null = afterBaseCode;
  let rateLimitStop = false, timeBudgetStop = false;
  const outcomes: Array<{ baseCode: string; name: string; result: string; moneydjCode?: string }> = [];
  for (const cand of candidates) {
    if (Date.now() - startedMs > MAPPING_BACKFILL_TIME_BUDGET_MS) { timeBudgetStop = true; break; }
    attempted++;
    try {
      const results = await searchMoneydjByName(cand.canonicalName);
      const match = pickUniqueExactMatch(cand.canonicalName, results);
      if (match) {
        matched++;
        outcomes.push({ baseCode: cand.baseCode, name: cand.canonicalName, result: "MATCHED", moneydjCode: match.moneydjCode });
        if (writeEnabled) {
          // fund_mappings 沒有 fund_id 的 unique constraint，用「有既有row就UPDATE，沒有才INSERT」
          // 取代ON CONFLICT；status沿用既有慣例(AMBIGUOUS/NORMALIZED_FULL_NAME_EXACT同一批欄位)，
          // 這裡標 NAME_EXACT_MATCH_BACKFILL 跟Yahoo那批backfill的EXACT_NAME_MATCH_BACKFILL一致風格。
          const existing = await prisma.$queryRawUnsafe<{ id: string }[]>(`SELECT id FROM fund_mappings WHERE fund_id = $1 LIMIT 1`, cand.representativeFundId);
          if (existing.length) {
            await prisma.$executeRawUnsafe(
              `UPDATE fund_mappings SET moneydj_code = $1, status = 'NAME_EXACT_MATCH_BACKFILL', candidate_count = 1, last_checked_at = now(), updated_at = now() WHERE id = $2`,
              match.moneydjCode, existing[0].id,
            );
          } else {
            await prisma.$executeRawUnsafe(
              `INSERT INTO fund_mappings (id, fund_id, moneydj_code, status, candidate_count, last_checked_at, created_at, updated_at)
               VALUES (gen_random_uuid()::text, $1, $2, 'NAME_EXACT_MATCH_BACKFILL', 1, now(), now(), now())`,
              cand.representativeFundId, match.moneydjCode,
            );
          }
        }
      } else {
        outcomes.push({ baseCode: cand.baseCode, name: cand.canonicalName, result: results.length === 0 ? "NO_RESULTS" : "AMBIGUOUS" });
      }
    } catch (e) {
      if (e instanceof MoneydjSearchRateLimitedError) { rateLimitStop = true; break; }
      outcomes.push({ baseCode: cand.baseCode, name: cand.canonicalName, result: "ERROR" });
    }
    lastBaseCode = cand.baseCode;
    await new Promise((r) => setTimeout(r, MAPPING_BACKFILL_DELAY_MS));
  }
  await writeCheckpoint(MAPPING_BACKFILL_JOB, "moneydj-mapping-backfill:cursor", runId, {
    lastSymbol: wrapped && attempted === 0 ? null : lastBaseCode,
    processed: attempted, succeeded: matched, failed: attempted - matched,
  });
  if (rateLimitStop) await setMoneydjCooldown(runId);
  await finishRun(runId, MAPPING_BACKFILL_JOB, "MONEYDJ", startedMs, {
    status: rateLimitStop || timeBudgetStop ? "PARTIAL" : "COMPLETED", attempted, completed: matched, inserted: writeEnabled ? matched : 0, updated: 0,
    failed: attempted - matched, retryableFailures: rateLimitStop ? 1 : 0, checkpointAfter: null,
    details: { writeEnabled, rateLimitStop, timeBudgetStop, wrapped, outcomes: outcomes.slice(0, 50) },
  });
  return { skipped: false, attempted, matched, writeEnabled };
}

export async function GET(request: Request) {
  if (!isAuthorizedCron(request)) return unauthorizedCron();

  // 429冷卻期：整支route（含下面的探測/backfill/主迴圈）都要尊重這個冷卻——撞到429之後接下來
  // COOLDOWN_HOURS小時內完全不發任何請求給MoneyDJ，包括探測步驟（探測排在冷卻期結束後的第一次
  // 執行才跑，不是自己另外搶跑）。
  const cooldown = await readCheckpoint(COOLDOWN_CHECKPOINT_KEY);
  const cooldownUntil = cooldown?.lastSymbol ? new Date(cooldown.lastSymbol) : null;
  if (cooldownUntil && cooldownUntil.getTime() > Date.now()) {
    return Response.json({ ok: true, job: JOB, skipped: true, reason: "COOLDOWN_AFTER_429", cooldownUntil: cooldownUntil.toISOString() });
  }

  // 代碼配對backfill——跑在既有主流程之前，獨立的run_key/try-catch，失敗不影響下面既有的holdings
  // 抓取流程。撞到429/被拒絕會設冷卻期（見函式內的setMoneydjCooldown呼叫），不只main loop自己
  // 撞到才算。2026-11-02：兩支一次性試查（search probe/holdings page probe）已COMPLETED並移除，
  // 不再跑在這裡。
  let mappingBackfillResult: Awaited<ReturnType<typeof runMappingBackfillOnce>> | { error: string } | null = null;
  try { mappingBackfillResult = await runMappingBackfillOnce(); } catch (e: any) { mappingBackfillResult = { error: String(e?.message ?? e) }; }

  const url = new URL(request.url);
  const batch = Math.min(MAX_BATCH, Math.max(1, Number(url.searchParams.get("batch") ?? DEFAULT_BATCH)));
  const startedMs = Date.now();

  const universeRows = await prisma.$queryRawUnsafe<Array<{ n: number }>>(
    `SELECT COUNT(*)::int AS n FROM fund_mappings m JOIN funds f ON f.id = m.fund_id
      WHERE m.moneydj_code IS NOT NULL
        AND f.id IN (SELECT asset_id FROM tw_purchasable_classification WHERE asset_type = 'FUND' AND status = 'APPROVED')`,
  );
  const universeCount = Number(universeRows[0]?.n ?? 0);

  const before = await readCheckpoint(CHECKPOINT_KEY);
  const runKey = quarterHourBucketKey("cloud-moneydj-fund");
  const { runId, skipped } = await beginRun({
    jobName: JOB,
    provider: PROVIDER,
    runKey,
    universeCount,
    batchSize: batch,
    checkpointBefore: before,
  });
  if (skipped) {
    return Response.json({ ok: true, job: JOB, skipped: true, reason: "run_key already present this 15-minute window", runKey });
  }

  let cursor = before?.lastSymbol ?? "";
  let wrapped = false;
  let codes = await nextCodes(cursor, batch);
  if (codes.length === 0 && cursor !== "") {
    wrapped = true;
    cursor = "";
    codes = await nextCodes(cursor, batch);
  }

  // 2026-10-22（使用者核准，共用資料庫負載第二項）: 預設(開關關閉)維持原本逐檔各自commit的
  // runMoneydjBatch，行為完全不變。開關開了才走runMoneydjBatchGrouped，把holdings寫入包成
  // MONEYDJ_FUND_BATCH_REFRESH_INNER_SIZE檔一個transaction。
  const batchRefreshEnabled = isMoneydjFundBatchRefreshEnabled();
  const innerBatchSize = moneydjFundBatchRefreshInnerSize();

  // 2026-11-02（VERIFIED，使用者核准，STALE_RUN_REAPED防線補強）: 上面flush()已經修好
  // MONEYDJ_DISCLOSURE_READBACK_FAILED這個已知的真根因，這裡再加一層保底——萬一main loop本身
  // 丟出任何其他沒預期到的例外，也要確保beginRun()已經寫入的那一列IN_PROGRESS會被正常收尾成
  // FAILED，而不是放著讓健康報告隔天才用STALE_RUN_REAPED收割，第一時間就能在run log看到
  // 真正的錯誤訊息。
  let outcome: Awaited<ReturnType<typeof runMoneydjBatchGrouped>>;
  try {
    outcome = batchRefreshEnabled
    ? await runMoneydjBatchGrouped(codes, {
        cursor,
        startedMs,
        timeBudgetMs: TIME_BUDGET_MS,
        innerBatchSize,
        perItemDelayMs: PER_ITEM_DELAY_MS,
        fetchOne: async (fund) => {
          try {
            const disclosure = await fetchMoneydjDisclosure(fund.moneydjCode);
            return { disclosure };
          } catch (error) {
            if (error instanceof MoneydjHoldingsNameOnlyError) {
              const { rowsPersisted } = await persistNameOnlyHoldings(prisma, {
                fundId: fund.fundId, moneydjCode: fund.moneydjCode, date: error.date, names: error.names,
              });
              return { nameOnly: { rowsPersisted } };
            }
            throw error;
          }
        },
        persistBatch: (items) =>
          persistMoneydjDisclosureBatch(
            prisma,
            items.map(({ fund, disclosure }) => ({ fundId: fund.fundId, shareClassId: null, moneydjCode: fund.moneydjCode, disclosure })),
          ),
        onProgress: (lastSymbol, counters) =>
          writeCheckpoint(JOB, CHECKPOINT_KEY, runId, {
            lastSymbol,
            processed: (before?.processed ?? 0) + counters.attempted,
            succeeded: (before?.succeeded ?? 0) + counters.updatedFunds,
            failed: (before?.failed ?? 0) + counters.failed,
          }),
      })
    : await runMoneydjBatch(codes, {
        cursor,
        startedMs,
        timeBudgetMs: TIME_BUDGET_MS,
        perItemDelayMs: PER_ITEM_DELAY_MS,
        processOne: (fund) =>
          fetchMoneydjDisclosure(fund.moneydjCode)
            .then((disclosure) =>
              persistMoneydjDisclosure(prisma, { fundId: fund.fundId, shareClassId: null, moneydjCode: fund.moneydjCode, disclosure }),
            )
            .catch(async (error) => {
              // Names-only disclosure (no weight at all) is a known, recognized page shape, not a
              // parse failure -- persist to its own dedicated table (never `holdings`, see
              // persistNameOnlyHoldings's own doc comment) and count it as handled, same as a normal
              // successful disclosure, instead of leaving it stuck in the generic failed/retry bucket.
              if (error instanceof MoneydjHoldingsNameOnlyError) {
                const { rowsPersisted } = await persistNameOnlyHoldings(prisma, {
                  fundId: fund.fundId, moneydjCode: fund.moneydjCode, date: error.date, names: error.names,
                });
                return { rowsPersisted, isNewMonth: true };
              }
              throw error;
            }),
        onProgress: (lastSymbol, counters) =>
          writeCheckpoint(JOB, CHECKPOINT_KEY, runId, {
            lastSymbol,
            processed: (before?.processed ?? 0) + counters.attempted,
            succeeded: (before?.succeeded ?? 0) + counters.updatedFunds,
            failed: (before?.failed ?? 0) + counters.failed,
          }),
      });
  } catch (error) {
    const message = String(error instanceof Error ? error.message : error).slice(0, 500);
    await finishRun(runId, JOB, PROVIDER, startedMs, {
      status: "FAILED", attempted: 0, completed: 0, inserted: 0, updated: 0, failed: 0,
      retryableFailures: 0, checkpointAfter: before, error: message,
      details: { batch_size: batch, wrapped, window_size: codes.length, master_fund_dedup: true, unexpected_main_loop_error: message },
    });
    return Response.json({ ok: false, job: JOB, runId, error: message }, { status: 500 });
  }
  const {
    attempted,
    updatedFunds,
    rowsPersisted,
    failed,
    retryable,
    http403,
    http429,
    alreadyCurrent,
    backoffStop,
    timeBudgetStop,
    failures,
    lastId,
  } = outcome;

  // Advance cursor to the last code we *reached*. If we stopped on backoff or the time budget, keep
  // the cursor there so the next run resumes from the same place. If the window was short, we hit
  // the tail -> wrap.
  const reachedEnd = !backoffStop && !timeBudgetStop && codes.length < batch;
  const nextCursor = reachedEnd ? "" : lastId;
  const after: CheckpointRow = {
    lastSymbol: nextCursor,
    processed: (before?.processed ?? 0) + attempted,
    succeeded: (before?.succeeded ?? 0) + updatedFunds,
    failed: (before?.failed ?? 0) + failed,
    updatedAt: new Date().toISOString(),
  };
  // Final write: same shape as saveProgress, but also resolves reachedEnd's wrap-to-start case,
  // which saveProgress (called mid-loop, before that's known) can't express.
  await writeCheckpoint(JOB, CHECKPOINT_KEY, runId, {
    lastSymbol: nextCursor,
    processed: after.processed,
    succeeded: after.succeeded,
    failed: after.failed,
  });

  if (http429 > 0) {
    const cooldownUntil = new Date(Date.now() + COOLDOWN_HOURS * 60 * 60 * 1000);
    await writeCheckpoint(JOB, COOLDOWN_CHECKPOINT_KEY, runId, {
      lastSymbol: cooldownUntil.toISOString(), processed: 0, succeeded: 0, failed: 0,
    });
  }

  const status =
    backoffStop || timeBudgetStop || (failed > 0 && updatedFunds === 0 && rowsPersisted === 0) ? "PARTIAL" : "COMPLETED";
  await finishRun(runId, JOB, PROVIDER, startedMs, {
    status,
    attempted,
    completed: attempted - failed,
    inserted: rowsPersisted,
    updated: updatedFunds,
    failed,
    retryableFailures: retryable,
    checkpointAfter: after,
    error: failures.length ? `${failures.length} failures; e.g. ${failures[0]?.reason}` : null,
    details: {
      checkpoint_before: before,
      batch_size: batch,
      wrapped,
      reached_end: reachedEnd,
      backoff_stop: backoffStop,
      time_budget_stop: timeBudgetStop,
      time_budget_ms: TIME_BUDGET_MS,
      window_size: codes.length,
      already_current: alreadyCurrent,
      http_403: http403,
      http_429: http429,
      http_5xx: 0,
      master_fund_dedup: true,
      sample_failures: failures.slice(0, 5),
    },
  });

  return Response.json({
    ok: true,
    job: JOB,
    runId,
    httpStatus: 200,
    checked: attempted,
    updated: updatedFunds,
    holdingRowsPersisted: rowsPersisted,
    alreadyCurrent,
    failed,
    retryableFailures: retryable,
    http403,
    http429,
    backoffStop,
    timeBudgetStop,
    checkpointBefore: before?.lastSymbol ?? null,
    checkpointAfter: nextCursor || "(wrapped to start)",
    wrapped,
    reachedEnd,
    universeCount,
    runtimeMs: Date.now() - startedMs,
    status,
    masterFundDedup: true,
    mappingBackfill: mappingBackfillResult,
  });
}
