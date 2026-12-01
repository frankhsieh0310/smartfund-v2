// Daily 08:30 Taipei health check across all six domestic/cloud pipelines this session built or
// touched: market-close-sync, etf-returns-sync, us-fund-nav-sync, sitca-nav-sync, offshore-nav-sync
// (all logged via production_scheduler_runs in THIS database), and tw-data-updater's institutional
// data (also logged here, in the same shared Postgres, since today's fix added run-logging there) and
// stock price data (NOT logged anywhere -- tw-data-updater's price-update.js never wrote to
// production_scheduler_runs; checked via stock_history freshness instead, the only signal available).
//
// Read-only: every check is a SELECT. The only write is the route's own run-log entry (finishRun),
// same existing table every other pipeline already uses -- no new table, no write to any business
// data table. Notification only fires on anomaly (lib/daily-health-report/notify.ts); a clean day
// writes the run log and returns, nothing else.
import { isAuthorizedCron, unauthorizedCron } from "@/lib/cron/authorize";
import { prisma } from "@/lib/prisma";
import { beginRun, finishRun, reapStaleRunningRuns, readCheckpoint, writeCheckpoint } from "@/lib/cloud-ingestion/runContext";
import { check00992BMonthlyReport } from "@/lib/daily-health-report/checkJkoamMonthlyReport";
import { checkPipelineRunLog, checkMoneydjParseFailures, evaluateFreshness, checkEtfDataSourceGap, evaluateYahooTwReturnConsistency, evaluateFredCommodityConsistency, evaluateTdccDividendConsistency, checkCommodityTechnicalCoverage, checkFundPerformanceCoverage, checkEtfPerformanceCoverage, checkEtfHistoryFreshness, checkFundHistoryFreshness, checkCoreUniverseEtfCoverage, checkCoreUniverseFundCoverage, checkCoreUniverseFundGapDetail, checkCoreUniverseEtfGapDetail, checkCoreUniverseFundKnownExceptionStatus, checkActiveEtfOfficialHoldingsCoverage, checkStockTechnicalLag, checkStockTechnicalSevereLag, checkStockTechnicalMarketFailureStreak, checkFundHoldingsLag, checkLocalScheduleReporting, checkCoreUniverseFundCurrencyFormat, evaluateFundCurrencyOfficialConsistency, checkAllJobsSustainedLowSuccessRate, type QueryFn, type YahooTwReturnSample, type FredCommoditySample, type FundCurrencyOfficialSample, type TdccDividendSample } from "@/lib/daily-health-report/checks";
import { fetchTdccOffshoreDividendCsv, SOURCE as TDCC_DIVIDEND_SOURCE } from "@/lib/cron/offshoreDividendTdccSync";
import { fetchTdccNavCsv, parseTdccNavCsv, parseTdccNavCsvRows, indexByCodeAcrossAgents, type TdccNavRow } from "@/lib/offshore-nav-sync/tdccBatchSource";
import { mapTdccCurrencyToIso, isValidIsoCurrency } from "@/lib/tdcc-currency-map";
import { fetchYahooChartPeriod } from "@/lib/services/dataProviders/yahoo/yahooClient";
// 2026-11-26（使用者核准，基金持股落後警報改用SITCA官方期限）：沿用這個repo既有的TWSE/TPEx
// 公告假日清單（跟twse-yahoo-daily/tpex-yahoo-daily這兩個Railway job共用同一份，不另外維護
// 第二份容易兩邊不一致的假日表），算出checkFundHoldingsLag需要的「次月第10個營業日」。
import productionYahooDailyJobsConfig from "@/config/production-yahoo-daily-jobs.json";
import { CORE_COMMODITY_ROOTS } from "@/lib/cron/commodityUpdate";
import { GLOBAL_TECHNICAL_MARKETS } from "@/lib/cron/stockTechnicalDaily";
import { notifyAnomaly } from "@/lib/daily-health-report/notify";
import { buildDailySummary } from "@/lib/daily-health-report/buildDailySummary";
import { summarizeSeverity, classifySeverity, anomalyFingerprint, countConsecutiveDays, isLowImpactCoverageGap } from "@/lib/daily-health-report/severity";
import { targetMonthEndIso } from "@/lib/cloud-ingestion/fundHoldings";
import { latestScheduledTradingDay, twseHasTradingDataForDate, tpexHasTradingDataForDate } from "@/lib/market-calendar/twseHolidayCalendar";
import { fetchYahooTwPerformance } from "@/lib/yahoo/twPerformancePage";
import { AllianzOfficialPcfAdapter } from "@/lib/etf-holdings-engine/adapters/allianz";
import { FhtOfficialPcfAdapter } from "@/lib/etf-holdings-engine/adapters/fht";
import { AbOfficialPcfAdapter } from "@/lib/etf-holdings-engine/adapters/ab";
import { CtbcOfficialPcfAdapter, resolveCtbcLatestDate } from "@/lib/etf-holdings-engine/adapters/ctbc";
import { BlackRockOfficialPcfAdapter } from "@/lib/etf-holdings-engine/adapters/blackrock";
import { FubonOfficialPcfAdapter } from "@/lib/etf-holdings-engine/adapters/fubon";
import { UpamcOfficialPcfAdapter } from "@/lib/etf-holdings-engine/adapters/upamc";
import { YuantaOfficialPcfAdapter } from "@/lib/etf-holdings-engine/adapters/yuanta";
import { CapitalOfficialPcfAdapter } from "@/lib/etf-holdings-engine/adapters/capital";
import { CathayOfficialPcfAdapter } from "@/lib/etf-holdings-engine/adapters/cathay";
import { JpmorganOfficialPcfAdapter } from "@/lib/etf-holdings-engine/adapters/jpmorgan";
import { KgiOfficialPcfAdapter } from "@/lib/etf-holdings-engine/adapters/kgi";
import { FirstOfficialPcfAdapter } from "@/lib/etf-holdings-engine/adapters/first";
import { SinoPacOfficialPcfAdapter } from "@/lib/etf-holdings-engine/adapters/sinopac";
import { TaishinOfficialPcfAdapter } from "@/lib/etf-holdings-engine/adapters/taishin";
import { NomuraOfficialPcfAdapter } from "@/lib/etf-holdings-engine/adapters/nomura";
import type { OfficialPcfAdapter } from "@/lib/etf-holdings-engine/types";

// 2026-10-20（使用者訂立）: EXTERNAL_DELAY 分類的查證機制。這個 map 讓健康報告能對缺資料的主動式
// ETF 直接呼叫該投信的官方 adapter 即時查一次，記下「官網當下顯示的最新資料日期」與「查詢時間」
// 當證據——跟 etf-official-holdings route.ts 裡 getIssuerUniverse 用同一套品牌關鍵字對應表，兩邊
// 保持一致。
const ACTIVE_ETF_ADAPTER_BY_KEYWORD: Array<{ keyword: string; adapter: OfficialPcfAdapter }> = [
  { keyword: "國泰", adapter: CathayOfficialPcfAdapter }, { keyword: "摩根", adapter: JpmorganOfficialPcfAdapter },
  { keyword: "安聯", adapter: AllianzOfficialPcfAdapter }, { keyword: "統一", adapter: UpamcOfficialPcfAdapter },
  { keyword: "聯博", adapter: AbOfficialPcfAdapter }, { keyword: "富邦", adapter: FubonOfficialPcfAdapter },
  { keyword: "中信", adapter: CtbcOfficialPcfAdapter }, { keyword: "凱基", adapter: KgiOfficialPcfAdapter },
  { keyword: "第一金", adapter: FirstOfficialPcfAdapter }, { keyword: "復華", adapter: FhtOfficialPcfAdapter },
  { keyword: "永豐", adapter: SinoPacOfficialPcfAdapter }, { keyword: "元大", adapter: YuantaOfficialPcfAdapter },
  { keyword: "群益", adapter: CapitalOfficialPcfAdapter }, { keyword: "台新", adapter: TaishinOfficialPcfAdapter },
  { keyword: "野村", adapter: NomuraOfficialPcfAdapter }, { keyword: "貝萊德", adapter: BlackRockOfficialPcfAdapter },
];
function resolveActiveEtfAdapter(name: string, provider: string): OfficialPcfAdapter | null {
  const hit = ACTIVE_ETF_ADAPTER_BY_KEYWORD.find((e) => name.includes(e.keyword) || provider.includes(e.keyword));
  return hit?.adapter ?? null;
}
// Bounded, best-effort: at most this many of the flagged gap tickers get a LIVE re-check per run (each
// one is a real external HTTP call to that issuer's own site), and the whole step gives up once this
// much wall-clock time has passed since route start -- same discipline as YAHOO_TW_CHECK_MAX_ELAPSED_MS
// above, so this new step can never itself reproduce the 2026-10-20 timeout. Anything not actually
// re-checked (skipped for budget, or the live call itself fails) stays SYSTEM by the default rule
// below -- EXTERNAL_DELAY is only ever assigned when a fresh, timestamped probe against the issuer's
// own site actually confirms its own latest date is still old.
const ACTIVE_ETF_VERIFY_MAX_ITEMS = 5;
const ACTIVE_ETF_VERIFY_MAX_ELAPSED_MS = 100_000;

export const runtime = "nodejs";
// 2026-10-20: raised from 60s after a real Vercel Runtime Timeout killed this route mid-run
// (production_scheduler_runs left a permanently-stuck IN_PROGRESS row, no finishRun ever reached --
// see YAHOO_TW_CHECK_MAX_ELAPSED_MS below for the actual root cause and the matching bail-out guard).
export const maxDuration = 180;
export const dynamic = "force-dynamic";
// Wall-clock cutoff (elapsed since route start) for the Yahoo奇摩 consistency loop below: each sample
// can take up to a 15s fetch timeout (fetchYahooTwPerformance) plus a mandatory 3.2s courtesy delay --
// 3 samples worst case is ~54.6s, which is almost exactly what pushed 2026-10-19's run to 54s and
// 2026-10-20's run past the old 60s maxDuration entirely (confirmed via Vercel's own "Task timed out
// after 60 seconds" log for that invocation -- the run never reached finishRun, so the stuck row never
// recorded an anomaly list at all, not even a real "0 anomalies" result). The loop now checks this
// before starting each sample and stops early once it's spent too long already (recording any
// remaining samples as fetchFailed, never fabricated), so a slow/rate-limited Yahoo day degrades this
// one check instead of risking the whole route again even at the new, larger maxDuration.
const YAHOO_TW_CHECK_MAX_ELAPSED_MS = 40_000;

const JOB = "DAILY_HEALTH_REPORT";
const query: QueryFn = (sql, params) => prisma.$queryRawUnsafe<any[]>(sql, ...params);

// Pipelines logged in THIS database's production_scheduler_runs (smartfund-v2's own crons, plus
// tw-data-updater's institutional-update which shares this same Postgres and started logging here
// as of today's fix).
//
// 2026-10-18 (使用者規則定案，第 2a 項): 原本的清單只有 6 支，這次排程耗時稽核找到的 11 支
// 風險排程（CLOUD_ETF_PRICE、CLOUD_FUND_NAV:SITCA、CLOUD_MONEYDJ_FUND、FUND_RETURNS_SYNC、
// TW_ETF_DAY_CHANGE、YAHOO_ETF_FULL_SWEEP、YAHOO_FUND_FULL_SWEEP、YAHOO_COMMODITY_TECHNICAL、
// HOLDINGS_ALT_SOURCE_SYNC、CLOUD_SEC_FINANCIAL_INCREMENTAL、CLOUD_CONSENSUS_INGEST）一個都不在
// 裡面——代表這些排程完全停擺，健康報告都不會發現。另外追查 TW ETF 覆蓋率時又多發現一支
// ETF_RETURNS_SYNC_TW 也沒被監控，一起加進來。CLOUD_FUND_NAV 的 job_id 實際帶 provider 後綴
// （見 beginRun 的 runKey 慣例），這裡用前綴比對，checkPipelineRunLog 內部若查不到完全比對的
// job_id 會回報 NO_RUN_IN_LAST_24H，之後如有需要可以再改成前綴查詢。
const RUN_LOG_PIPELINES = [
  // 2026-10-23（連線池唯讀事故後新增）: write-probe每15分鐘對write_probe_heartbeat做一次真實
  // UPDATE，失敗會立刻送Telegram通知（lib/daily-health-report/notify.ts），這裡再加一層：如果
  // 它整天都沒跑或整天都FAILED，健康報告也要能抓到、分類成SYSTEM。
  "WRITE_PROBE",
  "MARKET_CLOSE_SYNC_SHADOW",
  "ETF_RETURNS_SYNC",
  "ETF_RETURNS_SYNC_TW",
  "US_FUND_NAV_SYNC",
  "SITCA_NAV_SYNC",
  // 2026-10-22（使用者核准，第一條永久規則：只處理四類核心母體）: YAHOO_FUND_FULL_SWEEP（美國
  // 共同基金全量掃描，15,858檔，台灣買不到，不屬於四類核心母體）已經在這裡移除、Vercel
  // Workflow正式取消執行、vercel.json的每日啟動cron也已經拿掉——故意不再放進RUN_LOG_PIPELINES
  // 清單，避免它停掉之後被誤判成NO_RUN_IN_LAST_24H異常。看下面coreScopeGuard，改用「確保它
  // 沒有被重新啟動」的反向檢查取代。
  "OFFSHORE_NAV_SYNC",
  "INSTITUTIONAL_UPDATE",
  // 2026-10-29（使用者核准，重建13F排程）: 每天COMPLETED一次就算健康——大部分日子16個機構全部
  // 「本季已有申報」直接skip，只有季度截止日(2/14,5/15,8/14,11/14)後才會真的抓到新資料，這跟
  // 既有checkPipelineRunLog「今天有一次COMPLETED就不算異常」的邏輯相容，不會因為大部分時間是
  // no-op就被誤判。
  "CLOUD_SEC_13F_SYNC",
  "CLOUD_TW_BANK_RATE_SYNC",
  "FUND_ALLOCATION_SYNC",
  "YUANTA_TRACKING_DIFFERENCE_SYNC",
  "CLOUD_ETF_PRICE",
  "CLOUD_FUND_NAV:SITCA",
  "CLOUD_MONEYDJ_FUND",
  "FUND_RETURNS_SYNC",
  "TW_ETF_DAY_CHANGE",
  "YAHOO_ETF_FULL_SWEEP",
  "YAHOO_COMMODITY_TECHNICAL",
  "HOLDINGS_ALT_SOURCE_SYNC",
  "CLOUD_SEC_FINANCIAL_INCREMENTAL",
  "CLOUD_CONSENSUS_INGEST",
  "TW_PURCHASABLE_CLASSIFY",
  // 2026-10-21（使用者核准，第一優先修正第5項）: 這支排程完全不在清單裡，是10/20那次FAILED
  // run、以及10/16、10/17、10/19連續3天卡在IN_PROGRESS都沒被健康報告抓到的直接原因——這裡的
  // checkPipelineRunLog只檢查「有在清單裡」的job_id，不在清單裡的job不管跑成什麼樣子都不會
  // 被看到。
  "CLOUD_NEW_FUND_LISTING_DETECTION",
  // 2026-10-22（使用者核准，三.5稽核發現）: 同一種「回報成功但實際沒寫入」的問題——這支
  // route上游（economic_values的EFFR/ESTR/SONIA）從2026-08-10起就沒有新資料，但這個job
  // 本身每天照樣回報COMPLETED，因為沒被列在這個清單裡，checkPipelineRunLog完全不會檢查
  // 它的run log，連續40+天沒人發現。route本身已經改成寫入0筆時回報SKIPPED（見該檔案
  // 註解），這裡加進清單才能讓SKIPPED真的被health report看到。
  "FX_CARRY_CIP_ANALYTICS",
  // 2026-10-22（使用者核准，第二項）: 新的雲端cron，取代原本完全沒有排程、沒有run log的
  // 本機孤兒腳本（scripts/data/money-market/run-global-money-market.ts）。
  "MONEY_MARKET_RATES",
  // 2026-10-22（使用者核准，三.三全面盤點，5個平行代理稽核85個雲端cron後找到的缺口）：以下
  // 全部先前都不在這份清單裡，不管跑成什麼樣子（包括VERIFIED已經真的停擺的OFFSHORE_DIVIDEND_SYNC
  // 21天、CLOUD_TW_FUNDAMENTALS_REFRESH 6天、YAHOO_INDEX_QUOTE 39天）都不會被health report看到。
  "OFFSHORE_NAV_TDCC_SYNC",
  // 2026-10-29（使用者核准修正，VERIFIED）: OFFSHORE_DIVIDEND_SYNC這支route已經不在vercel.json的
  // cron清單裡了（最後一次真的被觸發是2026-10-24，之後vercel.json改用cloud-offshore-dividend-tdcc
  // 取代），不是停擺，是退役——跟先前local_schedule_reporting誤報已停用摩根排程是同一種模式。
  // 真正接手的CLOUD_OFFSHORE_DIVIDEND_TDCC原本完全不在這份清單裡（VERIFIED每天COMPLETED、
  // 554/554），改watch它才是對的。
  "CLOUD_OFFSHORE_DIVIDEND_TDCC",
  "DOMESTIC_DIVIDEND_SYNC",
  "EX_DATE_SYNC",
  "CLOUD_GLOBAL_PE_RECOMPUTE",
  "CLOUD_TW_FUNDAMENTALS_REFRESH",
  "CONSENSUS_LIVE_INGEST",
  "STOCK_TECHNICAL_DAILY_TW",
  "YAHOO_INDEX_HISTORY",
  // 2026-10-30（使用者核准，根治global_index_snapshots 47天未更新的根因）: 上面2026-10-29的
  // 註解診斷對了（phase=quote從未被排程過），但當時的處理是「移除監控」而不是「把排程補上」，
  // 導致問題只是不再被誤報、沒有真的解決。現在已經在vercel.json補上
  // `/api/cron/yahoo-index?phase=quote`（每天22:00 UTC，美股收盤後），所以YAHOO_INDEX_QUOTE
  // 重新加回這份清單正確監控。
  "YAHOO_INDEX_QUOTE",
  "FX_FORWARD_POINTS_REFERENCE_CURVE",
  "ALERT_DISPATCH",
  "ALERT_EVALUATE",
  // 2026-10-30（使用者核准，基金期間報酬率UNAVAILABLE根因修復的一部分）: 併進FUND_RETURNS_SYNC
  // 排程的mapping backfill步驟，自己的job_id單獨記錄方便稽核。有台北01:00-05:30的avoid window
  // （每天約4.5小時不執行），但其餘約19.5小時每20分鐘跑一次，用保守的flat-24h fallback（不放進
  // scheduleRegistry精確建模）足夠安全、不會誤報。
  "FUND_YAHOO_MAPPING_BACKFILL",
  // 2026-10-30（使用者核准，ETF折溢價接官方資料）: 併進CLOUD_ETF_PRICE排程（每小時:17），
  // 一次抓證交所MIS全市場ETF快照，自己的job_id單獨記錄。每小時跑一次，保守的flat-24h fallback
  // 足夠安全。
  "ETF_PREMIUM_DISCOUNT_SYNC",
];

export async function GET(request: Request) {
  if (!isAuthorizedCron(request)) return unauthorizedCron();

  const startedMs = Date.now();
  const today = new Date().toISOString().slice(0, 10);
  const runKey = `daily-health-report:${today}`;

  const { runId, skipped } = await beginRun({
    jobName: JOB, provider: "INTERNAL_HEALTH_CHECK", runKey,
    universeCount: 0, batchSize: 0, checkpointBefore: null,
  });
  if (skipped) {
    return Response.json({ ok: true, job: JOB, skipped: true, reason: "already ran today", runKey });
  }

  // 2026-10-31（使用者核准，STALE_RUN_REAPED保底機制）: 在算任何異常之前，先把全系統卡在
  // IN_PROGRESS超過15分鐘的執行紀錄收割掉，避免這種已知的「排程中斷、永遠沒呼叫finishRun」
  // 情況被checks.ts誤判成還在發生的SYSTEM異常。15分鐘涵蓋了目前所有cron route已知的
  // maxDuration(最長300秒=5分鐘)+5分鐘寬限，是保守值。
  const reapedStaleRuns = await reapStaleRunningRuns(15);

  const pipelineHealth = await Promise.all(RUN_LOG_PIPELINES.map((j) => checkPipelineRunLog(query, j)));

  // 2026-12-01（功能與數據完整度總盤點 第7項）: 上面checkPipelineRunLog只檢查RUN_LOG_PIPELINES
  // 手動清單裡的job，清單外的job不管成功率多低都不會被抓到（例如france-yahoo-daily單次執行
  // 9661筆只成功69筆、status照樣回報COMPLETED）。這支掃全部job_id、用「持續多次執行失敗率都
  // 偏高」當異常條件，不是單次意外。
  const jobSuccessRateAnomalies = await checkAllJobsSustainedLowSuccessRate(query);

  // 2026-10-19（使用者核准）: checkPipelineRunLog's benign-error check only ever looks at the first
  // sampled failure per run; this reads the full sample_failures array across the 24h window and
  // lists the ACTUAL fund codes behind any real (non-benign) MoneyDJ parse failure, per the user's
  // explicit requirement -- "其他解析不到的，一律算異常並列出代號".
  const moneydjParseFailures = await checkMoneydjParseFailures(query);

  // tw-data-updater's stock price pipeline has no run-log signal (its crons never wrote to this
  // table) -- the only available signal is data freshness itself, checked loosely (not a full
  // trading-calendar lookup, documented in checks.ts).
  const stockFreshRow = await prisma.$queryRawUnsafe<Array<{ max_date: string | null }>>(
    `SELECT to_char(max(date), 'YYYY-MM-DD') AS max_date FROM stock_history WHERE stock_id IN (SELECT id FROM stocks WHERE country = 'TW' LIMIT 200)`,
  );
  const stockFreshness = evaluateFreshness("tw_stock_price", stockFreshRow[0]?.max_date ?? null, 4);

  const domesticFundFreshRow = await prisma.$queryRawUnsafe<Array<{ max_date: string | null }>>(
    `SELECT to_char(max(latest_nav_date), 'YYYY-MM-DD') AS max_date FROM funds WHERE COALESCE(data_provider, '') NOT IN ('yahoo', 'SEC')`,
  );
  const domesticFundFreshness = evaluateFreshness("domestic_fund_nav", domesticFundFreshRow[0]?.max_date ?? null, 4);

  // 2026-10-22（使用者核准，第13項持續健檢的延伸稽核）：fx_metrics整張表過去完全沒有
  // freshness check，CBOE三個指數停止更新長達數月都沒人發現。這裡用整張表最新一筆
  // observed_at（不分metric種類），但明確排除以下三個已經VERIFIED官方永久停編的legacy
  // CBOE外匯選擇權波動率指數（metric=FX_OPTION_IMPLIED_VOL_INDEX_30D，pair_symbol分別
  // 是EVZ/BPVIX/JYVIX）——這三個不是「我們的程式忘了更新」，是官方本身已經不再發布：
  //   - EVZ（歐元選擇權波動率指數）：CBOE官方公告自2025-01-27起停止編製／發布
  //     （https://www.cboe.com/, CBOE官方停編公告PDF；FRED鏡像序列EVZCLS已標記
  //     "DISCONTINUED"，最後資料2025-03-11，與本資料庫吻合：
  //     https://fred.stlouisfed.org/series/EVZCLS）。
  //   - BPVIX（英鎊選擇權波動率指數）：本資料庫最後一筆observed_at是2023-07-14，
  //     CBOE官網／FRED都已查無任何更晚的官方發布，判定為官方停編
  //     （https://www.cboe.com/us/indices/dashboard/BPVIX/）。
  //   - JYVIX（日圓選擇權波動率指數）：本資料庫最後一筆observed_at是2022-11-07，
  //     同樣官方端查無更晚發布，判定為官方停編
  //     （https://www.cboe.com/us/indices/dashboard/JYVIX/）。
  // 這三個指數本身的本機抓取排程（\SmartFund_FX_Options_Public）已於2026-10-22停用
  // （Disable，保留排程本身與route程式碼，未刪除），不再每天嘗試一定失敗的官方抓取。
  // 只排除這三個代碼，fx_metrics其他所有指標（RETURN_*/CARRY_*/CROSS_RATE_MID等）
  // 照常納入下面的新鮮度檢查，不受影響。
  const fxMetricsFreshRow = await prisma.$queryRawUnsafe<Array<{ max_date: string | null }>>(
    `SELECT to_char(max(observed_at), 'YYYY-MM-DD') AS max_date FROM fx_metrics
     WHERE NOT (metric = 'FX_OPTION_IMPLIED_VOL_INDEX_30D' AND pair_symbol IN ('EVZ','BPVIX','JYVIX'))`,
  );
  const fxMetricsFreshness = evaluateFreshness("fx_metrics", fxMetricsFreshRow[0]?.max_date ?? null, 4);

  // 2026-10-22（使用者核准，第二項）: EFFR/ESTR/SONIA這三個序列本身過去也完全沒有新鮮度檢查，
  // 是造成40+天沒人發現的直接原因之一。改用雲端cron（/api/cron/money-market-rates）之後，
  // 這裡直接檢查economic_values自己的最新日期，不透過下游的fx_metrics間接推論。
  const moneyMarketFreshRow = await prisma.$queryRawUnsafe<Array<{ max_date: string | null }>>(
    `SELECT to_char(max(v.date), 'YYYY-MM-DD') AS max_date
     FROM economic_values v JOIN economic_series s ON s.id = v.series_id
     WHERE (s.provider, s.series_id) IN (
       ('Federal Reserve Bank of New York','EFFR'), ('European Central Bank','ESTR'), ('Bank of England','SONIA')
     )`,
  );
  const moneyMarketFreshness = evaluateFreshness("money_market_rates_effr_estr_sonia", moneyMarketFreshRow[0]?.max_date ?? null, 4);

  // 2026-10-22（使用者核准，三.三全面盤點）: global_index_snapshots之前完全沒有freshness
  // check——VERIFIED最新as_of_date卡在2026-09-13，已經39天沒更新，YAHOO_INDEX_QUOTE這個job
  // 也不在RUN_LOG_PIPELINES清單裡，兩個缺口疊加，完全沒人發現。
  const globalIndexFreshRow = await prisma.$queryRawUnsafe<Array<{ max_date: string | null }>>(
    `SELECT to_char(max(as_of_date), 'YYYY-MM-DD') AS max_date FROM global_index_snapshots`,
  );
  const globalIndexFreshness = evaluateFreshness("global_index_snapshots", globalIndexFreshRow[0]?.max_date ?? null, 4);

  // 2026-10-23（使用者核准）: 一般投資人複委託買不到的美股ETF（虛擬資產現貨/期貨、超過2倍正向
  // /1倍反向槓桿）已經排除成EXCLUDED_RETAIL_RESTRICTED，lib/tw-purchasable/classify.ts每天重新
  // 分類時會自動套用同一條規則。這裡做反向檢查：如果這個數字掉到低於238（2026-10-23第一次套用
  // 這條規則時的檔數），代表有東西把本該排除的ETF錯誤改回APPROVED，需要立刻查。
  const retailRestrictedCountRow = await prisma.$queryRawUnsafe<Array<{ n: number }>>(
    `SELECT count(*)::int AS n FROM tw_purchasable_classification WHERE asset_type='ETF' AND status='EXCLUDED_RETAIL_RESTRICTED'`,
  );
  const retailRestrictedCount = retailRestrictedCountRow[0]?.n ?? 0;
  const RETAIL_RESTRICTED_MIN_BASELINE = 238;
  const retailRestrictedDropped = retailRestrictedCount < RETAIL_RESTRICTED_MIN_BASELINE;

  // 2026-10-24（使用者核准）: 0050 等 535 檔核心母體 ETF 詳情頁一度 404，根因是 etf_history
  // 落後同交易所其他 ETF（詳見 app/api/cron/etf-history-gap-backfill/route.ts 開頭的完整說明）。
  // 詳情頁已改成不再因為資料不夠新就擋頁面，但「落後同交易所其他 ETF 超過 5 天」本身仍然是真正
  // 的資料異常，要能被健康報告看見——用同一個「落後同交易所peer-max」判斷法，不需要交易所假期
  // 日曆，一般假日本來就是全交易所一起落後、不會誤報。
  const etfHistoryGapRows = await prisma.$queryRawUnsafe<Array<{ n: number }>>(`
    WITH peer_max AS (
      SELECT e.exchange, MAX(h.date) AS max_date
      FROM etfs e JOIN etf_history h ON h.etf_id = e.id
      WHERE e.id IN (SELECT asset_id FROM tw_purchasable_classification WHERE asset_type='ETF' AND status='APPROVED') AND h.price IS NOT NULL
      GROUP BY e.exchange
    )
    SELECT count(*)::int AS n FROM etfs e
    JOIN peer_max pm ON pm.exchange = e.exchange
    WHERE e.id IN (SELECT asset_id FROM tw_purchasable_classification WHERE asset_type='ETF' AND status='APPROVED')
      AND e.is_active = true
      AND (SELECT MAX(h.date) FROM etf_history h WHERE h.etf_id = e.id AND h.price IS NOT NULL) < pm.max_date - INTERVAL '5 days'
  `);
  const etfHistoryGapCount = etfHistoryGapRows[0]?.n ?? 0;
  const ETF_HISTORY_GAP_MAX = 0;
  const etfHistoryGapExceeded = etfHistoryGapCount > ETF_HISTORY_GAP_MAX;
  // 同一批落後ETF的明細（給下面的Yahoo即時核實用，跟core_universe_etf_gap同一套證據紀律）。
  const etfHistoryGapDetailRows = etfHistoryGapExceeded ? await prisma.$queryRawUnsafe<Array<{ code: string; name: string; dataSource: string | null; ownLatestDate: Date }>>(`
    WITH peer_max AS (
      SELECT e.exchange, MAX(h.date) AS max_date
      FROM etfs e JOIN etf_history h ON h.etf_id = e.id
      WHERE e.id IN (SELECT asset_id FROM tw_purchasable_classification WHERE asset_type='ETF' AND status='APPROVED') AND h.price IS NOT NULL
      GROUP BY e.exchange
    )
    SELECT e.code, e.name, e.data_source AS "dataSource", (SELECT MAX(h.date) FROM etf_history h WHERE h.etf_id = e.id AND h.price IS NOT NULL) AS "ownLatestDate"
    FROM etfs e
    JOIN peer_max pm ON pm.exchange = e.exchange
    WHERE e.id IN (SELECT asset_id FROM tw_purchasable_classification WHERE asset_type='ETF' AND status='APPROVED')
      AND e.is_active = true
      AND (SELECT MAX(h.date) FROM etf_history h WHERE h.etf_id = e.id AND h.price IS NOT NULL) < pm.max_date - INTERVAL '5 days'
    LIMIT 20
  `) : [];

  // 2026-10-24（使用者核准，10/23 颱風臨時休市案例驗證過）: 單靠「跟同交易所 peer-max 比」或
  // 單靠年度開休市日曆都分不出「真的休市（例如颱風臨時公告，不在年度日曆裡）」跟「整個交易所的
  // 資料都沒進來」——兩種情況看起來一樣（大家都停在同一天）。這裡在日曆判斷「應該是交易日」之後，
  // 再即時查一次證交所／櫃買中心自己當天的盤後資料（twseHasTradingDataForDate／
  // tpexHasTradingDataForDate）：兩邊官方自己都沒有資料 → 判定為臨時休市，不算異常，只在報告裡
  // 註記；只有官方有資料、我們卻沒有的時候，才列為 SYSTEM 異常。
  let twMarketWideGap: { scheduledTradingDay: string; actualLatestDate: string | null } | null = null;
  let twAdHocClosureNote: string | null = null;
  try {
    const scheduledDay = await latestScheduledTradingDay();
    const twLatestRow = await prisma.$queryRawUnsafe<Array<{ max_date: Date | null }>>(`
      SELECT MAX(h.date) AS max_date FROM etfs e JOIN etf_history h ON h.etf_id = e.id
      WHERE e.exchange IN ('TWSE','TPEx')
        AND e.id IN (SELECT asset_id FROM tw_purchasable_classification WHERE asset_type='ETF' AND status='APPROVED')
        AND h.price IS NOT NULL
    `);
    const twLatestDate = twLatestRow[0]?.max_date ?? null;
    if (!twLatestDate || twLatestDate.getTime() < scheduledDay.getTime()) {
      const [twseHasData, tpexHasData] = await Promise.all([
        twseHasTradingDataForDate(scheduledDay),
        tpexHasTradingDataForDate(scheduledDay),
      ]);
      if (twseHasData === false && tpexHasData === false) {
        twAdHocClosureNote = `${scheduledDay.toISOString().slice(0, 10)}：官方無交易資料，判定為臨時休市`;
      } else {
        twMarketWideGap = { scheduledTradingDay: scheduledDay.toISOString().slice(0, 10), actualLatestDate: twLatestDate?.toISOString().slice(0, 10) ?? null };
      }
    }
  } catch {
    // 證交所日曆端點暫時打不到：不要讓整份健康報告掛掉，這一項檢查這次先跳過，不當成異常。
  }

  // 2026-10-22（使用者核准，第一條永久規則）: YAHOO_FUND_FULL_SWEEP（美國共同基金全量掃描，
  // 不屬於四類核心母體）已經永久停用——這裡做反向檢查，確保它沒有被意外重新啟動（例如有人
  // 不小心把vercel.json的cron entry加回去，或Vercel Workflow被重新start()）。過去24小時內
  // 如果出現任何一筆新的執行紀錄，就是異常。
  const decommissionedRows = await prisma.$queryRawUnsafe<Array<{ job_id: string; started_at: string }>>(
    `SELECT job_id, started_at::text FROM production_scheduler_runs
     WHERE job_id IN ('YAHOO_FUND_FULL_SWEEP', 'YAHOO_FUND_ENRICH_REPAIR', 'YAHOO_FUND_UNIVERSE_DISCOVERY')
       AND started_at > now() - interval '24 hours'
     ORDER BY started_at DESC`,
  );
  const decommissionedJobReactivated = decommissionedRows.length > 0;

  // 2026-10-18 (使用者規則定案，第 2b 項): 判斷依據從「排程有沒有報錯」改成「母體裡真的有
  //多少比例在最近一個更新日拿到資料」。只挑小表（fund_performances/etf_performances/
  // futures_technical_analytics）——etf_history／fund_history 這兩張大表故意沒做，見
  // checks.ts 裡 evaluateCoverage 的註解說明為什麼。
  const coreRootIds = CORE_COMMODITY_ROOTS.map((r) => r.rootId);
  // 2026-10-18（第 3c 項）: 新增「核心母體」覆蓋率——只算 tw_purchasable_classification 裡
  // status='APPROVED' 的資產，目標 100%、未達標會標異常；原本的 4 項全部改成非核心（已經在
  // checks.ts 裡用 suppressAnomaly=true），只列數字參考，不再觸發異常。
  const [fundPerformanceCoverage, etfPerformanceCoverage, commodityTechnicalCoverage, etfHistoryFreshness, fundHistoryFreshness, coreUniverseEtfCoverage, coreUniverseFundCoverage] = await Promise.all([
    checkFundPerformanceCoverage(query),
    checkEtfPerformanceCoverage(query),
    checkCommodityTechnicalCoverage(query, coreRootIds),
    checkEtfHistoryFreshness(query),
    checkFundHistoryFreshness(query),
    checkCoreUniverseEtfCoverage(query, 4),
    checkCoreUniverseFundCoverage(query, 4),
  ]);
  const coverage = [fundPerformanceCoverage, etfPerformanceCoverage, commodityTechnicalCoverage, etfHistoryFreshness, fundHistoryFreshness, coreUniverseEtfCoverage, coreUniverseFundCoverage];
  const etfDataSourceGap = await checkEtfDataSourceGap(query);
  const activeEtfOfficialHoldings = await checkActiveEtfOfficialHoldingsCoverage(query, 4);
  // 2026-11-16（使用者核准，第三項告警降噪）: 要判斷STOCK_TECHNICAL_LAG是不是連續第2天以上，
  // 需要先讀到「今天以前」每一天這支健康報告自己存的details.anomalies——跟下面原本就有的
  // consecutiveDaysByFingerprint邏輯共用同一份14天歷史查詢，提早到這裡抓一次，不重複查詢。
  // historicalAllAnomalySetsNewestFirst故意不filter成只剩BLOCKING（跟後面的
  // historicalBlockingSetsNewestFirst不同）：STOCK_TECHNICAL_LAG第1天出現時會被降級成MINOR，
  // 不會進到「昨天的BLOCKING集合」裡，如果只看BLOCKING歷史，第2天永遠數不到「昨天也有」，
  // 連續天數就永遠卡在1——所以這裡要看「昨天的原始anomalies清單裡有沒有這個fingerprint」，
  // 不管昨天那筆被分級成BLOCKING還是MINOR。
  const healthReportHistoryRows = await prisma.$queryRawUnsafe<{ details: any }[]>(
    `SELECT details FROM production_scheduler_runs
      WHERE job_id = $1 AND status IN ('COMPLETED','PARTIAL') AND details IS NOT NULL
      ORDER BY started_at DESC LIMIT 14`,
    JOB,
  );
  const historicalAllAnomalySetsNewestFirst = healthReportHistoryRows.map((r) => {
    const hist: any[] = Array.isArray(r.details?.anomalies) ? r.details.anomalies : [];
    return new Set(hist.map((a) => anomalyFingerprint(a)));
  });

  // 2026-11-05（使用者核准，補上個股技術指標的資料結果檢查）: 比對stock_technical跟
  // stock_history——「價格已經有新一天、技術指標還停在舊日期」直接代表使用者畫面上的技術分析
  // 可能是舊的，跟ACTIVE_ETF_OFFICIAL_HOLDINGS_GAP同一種「資料結果型」檢查，分級歸BLOCKING。
  //
  // 2026-11-16（使用者核准，第三項告警降噪）: 原本「任何一檔落後一天」就直接算異常、當天就推播，
  // 會把「這次run剛好卡在價格跟技術指標寫入的中間、下次run就自己補上」這種單日時間差也當成真的
  // 異常。改成只有連續2天以上都偵測到同一檔/同一批落後時才算BLOCKING會推播的異常；第1天先記錄
  // 但降級成MINOR（不在推播明細裡列出來，只計入「一般」的數量），第2天如果還在，才真正BLOCKING
  // 推播。「連續天數」沿用上面已經有的anomalyFingerprint/countConsecutiveDays機制（跟BLOCKING
  // 清單的「已連續N天」標示同一套，不另外發明、不需要新的DB表或欄位）。
  const stockTechnicalLag = await checkStockTechnicalLag(query, 10);
  const stockTechnicalLagConsecutiveDays = stockTechnicalLag.anomaly
    ? countConsecutiveDays(anomalyFingerprint({ type: "STOCK_TECHNICAL_LAG" }), historicalAllAnomalySetsNewestFirst)
    : 0;
  // 2026-11-27（使用者核准，上架前必修第3項）：跟上面那個「只查TW、落後1天就算」的敏感檢查
  // 分開——這個門檔10個交易日，掃全部市場，一偵測到就是BLOCKING（見severity.ts，不用連續天數
  // 累積的gate，因為門檔本身已經證明是持續性問題）。
  const stockTechnicalSevereLag = await checkStockTechnicalSevereLag(query, 10, 10);
  // 2026-11-27（使用者核准，輪轉排程連續失敗第3次才推進市場後的對應報告項）：這個跟上面兩個
  // 技術指標「資料結果」檢查性質不同，是排程症狀型——只代表stock-technical-daily-global這個
  // 輪轉排程連續2次執行都失敗（不是資料本身落後，資料落後已經有上面STOCK_TECHNICAL_SEVERE_LAG
  // 10個交易日的檢查單獨把關）。只列出，不走BLOCKING/MINOR/EXTERNAL分級、不佔用那套「連續N天」
  // 計數，也不觸發額外推播——併入extraNotices，跟著原本就會發的每日報告訊息一起顯示一次。
  const stockTechnicalMarketFailureStreak = await checkStockTechnicalMarketFailureStreak(
    query, Object.keys(GLOBAL_TECHNICAL_MARKETS), 2,
  );
  // 2026-11-05（使用者核准，補上基金持股的資料結果檢查）: targetMonthEndIso跟cloud-fund-holdings
  // 節流用的是同一個函式/同一套「上個月底」定義，兩邊判斷基準一致。
  // 2026-11-26（使用者核准，第二輪降噪）：改用SITCA官方期限「次月第10個營業日」判斷，不是日曆日
  // 15號近似值——假日清單沿用這個repo既有的TWSE/TPEx公告假日來源（twse-yahoo-daily跟
  // tpex-yahoo-daily這個config本來就該是同一份假日表，取其中一個即可，兩者內容本來就一致）。
  const twHolidaysForFundDeadline: string[] =
    productionYahooDailyJobsConfig.jobs.find((j) => j.id === "twse-yahoo-daily")?.holidays ?? [];
  const fundHoldingsLag = await checkFundHoldingsLag(query, targetMonthEndIso(), 10, new Date(), twHolidaysForFundDeadline);
  const localScheduleReporting = await checkLocalScheduleReporting(query);

  // 2026-10-21（使用者核准）: core_universe_fund 覆蓋率缺口的證據分類——VERIFIED 直接查證過：
  // 1) null-provider／SITCA 這兩類的缺口，SITCA_NAV_SYNC 本身已經是即時查 DB（不是靠名單，見
  //    checks.ts 註解），不是名單問題；真正根因要看 SITCA 官方 CSV 當天到底公布了什麼。
  // 2) tdcc-offshore 這一類才是真正的「名單」問題（offshore-nav-sync 的 mapping 是 2026-10-12
  //    的一次性清單，見 discoverMapping.ts），已經用自我擴充機制修好，這裡不用再查證據——新
  //    發現的對應關係會在下一輪 offshore-nav-sync 執行時自動補上。
  // 一次性抓 SITCA 公開 CSV（不需要金鑰、不是逐檔查詢），對缺口裡的 null-provider/SITCA 基金用
  // 基金統編（=funds.code）比對：CSV 裡這個代號的淨值欄位是 "-"（已存在但還沒公布首次淨值）才算
  // EXTERNAL_DELAY；代號完全不在 CSV 裡、但本方資料庫顯示先前有過真實淨值（代表來源端可能暫停
  // 這檔的淨值公告）也算 EXTERNAL_DELAY，附上「查詢時間＋先前最後淨值日期」當證據；代號在 CSV
  // 裡有真實數值、我方卻沒寫入，才是真正的 SYSTEM 問題（我方排程/比對邏輯有缺口，需要另外查）。
  const coreUniverseFundGapRows = await checkCoreUniverseFundGapDetail(query, 4);
  const coreUniverseFundGapWithEvidence: Array<{
    code: string | null; name: string; dataProvider: string | null;
    category: "SYSTEM" | "EXTERNAL_DELAY"; reason: string; checkedAt: string;
  }> = [];
  // 2026-10-21（使用者核准）: a fund still approved for sale (confirmed via the official source)
  // whose share class has NEVER had a NAV published at all (latestNavDate IS NULL -- not "reported
  // before, now stale") is its own category, not a daily-recurring EXTERNAL_DELAY anomaly. VERIFIED
  // live: MGF35/MGF38 (hongleong Dragon Growth/India Equity I-acc) and the Russia/UEAHAA pair, plus
  // 11 SITCA domestic share classes, all still show up in TDCC/SITCA's own "approved for sale"
  // dataset today with zero NAV ever published. Counted here, surfaced once as a count
  // (details.core_universe_fund_never_reported_count), and excluded from the anomaly list entirely.
  const coreUniverseFundNeverReported: Array<{ code: string | null; name: string; dataProvider: string | null }> = [];
  // hoisted out of the block below so the 幣別健康檢查 further down can reuse this same fetch
  // instead of calling the SITCA CSV endpoint a second time.
  let sitcaCsvRows: string[][] | null = null;
  {
    const checkedAt = new Date().toISOString();
    let sitcaFetchError: string | null = null;
    try {
      const res = await fetch("https://www.sitca.org.tw/MemberK0000/F/03/nav.csv", { signal: AbortSignal.timeout(15_000) });
      if (!res.ok) throw new Error(`SITCA_CSV_HTTP_${res.status}`);
      const text = await res.text();
      sitcaCsvRows = text.split("\n").map((l) => l.split(","));
    } catch (e) {
      sitcaFetchError = e instanceof Error ? e.message : String(e);
    }
    const sitcaByCode = new Map<string, string>(); // code -> nav string ("-" means not yet published)
    // 2026-10-28（VERIFIED根因修正）: 原本只存NAV值、沒存日期(cols[0])，導致「SITCA CSV裡這個
    // 代號有值」就直接判SYSTEM，完全沒比較那個值的日期是不是真的比我方latestNavDate新。
    // 直接查證：SITCA官方CSV本身同時混著20261022跟20261027兩種日期(3987筆20261022、489筆
    // 20261027)，代表SITCA自己對大部分基金就是只公布到10/22——這些代號在CSV裡「有值」沒錯，
    // 但那個值的日期跟我方latestNavDate一樣舊，官方沒有更新≠我們過期，應該是EXTERNAL_DELAY，
    // 不是SYSTEM。改成同時存日期，用日期比較決定分類（CLAUDE.md「資料新鮮度判斷」規則）。
    const sitcaDateByCode = new Map<string, string>(); // code -> "YYYY-MM-DD"
    if (sitcaCsvRows) {
      for (const cols of sitcaCsvRows) {
        if (cols.length >= 7 && cols[3]) {
          const rawDate = (cols[0] ?? "").trim();
          const iso = /^\d{8}$/.test(rawDate) ? `${rawDate.slice(0, 4)}-${rawDate.slice(4, 6)}-${rawDate.slice(6, 8)}` : null;
          const existingDate = sitcaDateByCode.get(cols[3]);
          if (!existingDate || (iso && iso > existingDate)) {
            sitcaByCode.set(cols[3], cols[6]);
            if (iso) sitcaDateByCode.set(cols[3], iso);
          }
        }
      }
    }

    for (const fund of coreUniverseFundGapRows) {
      if (fund.dataProvider === "tdcc-offshore") continue; // handled separately below (TDCC dataset 3-4, not SITCA)
      if (!sitcaCsvRows) {
        coreUniverseFundGapWithEvidence.push({ code: fund.code, name: fund.name, dataProvider: fund.dataProvider, category: "SYSTEM", reason: `SITCA_CSV_FETCH_FAILED: ${sitcaFetchError}`, checkedAt });
        continue;
      }
      const csvNav = fund.code ? sitcaByCode.get(fund.code) : undefined;
      const csvDate = fund.code ? sitcaDateByCode.get(fund.code) : undefined;
      if (csvNav === "-" || csvNav === "") {
        if (fund.latestNavDate === null) {
          coreUniverseFundNeverReported.push({ code: fund.code, name: fund.name, dataProvider: fund.dataProvider });
        } else {
          coreUniverseFundGapWithEvidence.push({ code: fund.code, name: fund.name, dataProvider: fund.dataProvider, category: "EXTERNAL_DELAY", reason: "SITCA_LISTED_NAV_NOT_YET_PUBLISHED", checkedAt });
        }
      } else if (csvNav === undefined) {
        coreUniverseFundGapWithEvidence.push({ code: fund.code, name: fund.name, dataProvider: fund.dataProvider, category: "EXTERNAL_DELAY", reason: "ABSENT_FROM_TODAYS_SITCA_CSV_DESPITE_PRIOR_REAL_NAV", checkedAt });
      } else if (csvDate && fund.latestNavDate && csvDate <= fund.latestNavDate) {
        coreUniverseFundGapWithEvidence.push({ code: fund.code, name: fund.name, dataProvider: fund.dataProvider, category: "EXTERNAL_DELAY", reason: `SITCA_OWN_DATA_ALSO_STALE_AT_${csvDate}`, checkedAt });
      } else {
        coreUniverseFundGapWithEvidence.push({ code: fund.code, name: fund.name, dataProvider: fund.dataProvider, category: "SYSTEM", reason: `SITCA_HAS_REAL_NAV_${csvNav}_DATED_${csvDate ?? "UNKNOWN"}_NOT_INGESTED`, checkedAt });
      }
    }

    // tdcc-offshore: 2026-11-02（VERIFIED，使用者核准，修補監控盲區）: 原本只對latestNavDate=null
    // 的子集查「TDCC 3-4完全沒有這筆」當never-reported，latestNavDate不是null的全部tdcc-offshore
    // 缺口直接continue跳過、完全沒有逐檔證據分類——VERIFIED這個盲區讓11/1一次新增的3,702檔境外
    // 基金完全不會出現在SYSTEM或EXTERNAL_DELAY任何一邊，只看得到粗略的覆蓋率%。改成跟domestic
    // (SITCA)同一套邏輯：用TDCC自己的3-4每日淨值CSV（跟offshore-nav-tdcc-sync同一份資料來源、
    // 同一套parseTdccNavCsv/indexByCode，不重複寫一份解析邏輯）逐檔比對，分類SYSTEM/
    // EXTERNAL_DELAY/never-reported。
    const tdccOffshoreGapRows = coreUniverseFundGapRows.filter((f) => f.dataProvider === "tdcc-offshore");
    if (tdccOffshoreGapRows.length > 0) {
      const checkedAt = new Date().toISOString();
      let tdccNavFetchError: string | null = null;
      let tdccNavByName: Map<string, TdccNavRow> | null = null;
      let tdccNavByCode: Map<string, TdccNavRow> | null = null;
      try {
        // 2026-11-05使用者第二輪核准修正：52檔「換總代理」基金不准歸類成EXTERNAL_DELAY——即使
        // 我方綁定的code自己的資料沒錯，只要同一ISIN下另一個總代理已經有更新淨值，對使用者來說
        // 我方畫面還是舊的，這是我方的問題。indexByCodeAcrossAgents()以ISIN(或名稱+幣別)把同一檔
        // 基金的所有總代理code視為一組，一律取組內最新淨值，這裡的比對也跟著用這個結果，
        // 才不會把「其實我方可以追到更新資料、只是沒追」誤判成SYSTEM以外的EXTERNAL_DELAY。
        const csvText = await fetchTdccNavCsv();
        tdccNavByName = parseTdccNavCsv(csvText);
        tdccNavByCode = indexByCodeAcrossAgents(parseTdccNavCsvRows(csvText));
      } catch (e) {
        tdccNavFetchError = e instanceof Error ? e.message : String(e);
      }
      for (const fund of tdccOffshoreGapRows) {
        if (!tdccNavByName || !tdccNavByCode) {
          coreUniverseFundGapWithEvidence.push({ code: fund.code, name: fund.name, dataProvider: fund.dataProvider, category: "SYSTEM", reason: `TDCC_NAV_CSV_FETCH_FAILED: ${tdccNavFetchError}`, checkedAt });
          continue;
        }
        const row = (fund.code && tdccNavByCode.get(fund.code)) || tdccNavByName.get(fund.name);
        if (!row) {
          // 不在這次3-4 CSV裡——可能是官方還沒公布首次淨值（含TDCC自己的-9999尚未申報sentinel，
          // parseTdccNavCsv已經過濾掉），也可能是TDCC暫停了這檔的淨值公告。跟SITCA那段同一套區分：
          // 我方從來沒有過真實淨值(latestNavDate為null) -> never-reported，排除在異常清單外；
          // 我方以前有過真實淨值、現在官方CSV卻完全找不到 -> EXTERNAL_DELAY，不是我方的錯。
          if (fund.latestNavDate === null) {
            coreUniverseFundNeverReported.push({ code: fund.code, name: fund.name, dataProvider: fund.dataProvider });
          } else {
            coreUniverseFundGapWithEvidence.push({ code: fund.code, name: fund.name, dataProvider: fund.dataProvider, category: "EXTERNAL_DELAY", reason: "ABSENT_FROM_TODAYS_TDCC_NAV_CSV", checkedAt });
          }
          continue;
        }
        if (fund.latestNavDate && row.navDate <= fund.latestNavDate) {
          // TDCC自己最新公布的日期也不比我方latestNavDate新——官方沒有更新≠我們過期（CLAUDE.md
          // 資料新鮮度規則），包含「latestNavDate是剛建檔時從3-2種的初始值、剛好等於3-4今天的
          // 最新日期」這種新基金的正常穩態。
          coreUniverseFundGapWithEvidence.push({ code: fund.code, name: fund.name, dataProvider: fund.dataProvider, category: "EXTERNAL_DELAY", reason: `TDCC_OWN_DATA_ALSO_STALE_AT_${row.navDate}`, checkedAt });
        } else {
          coreUniverseFundGapWithEvidence.push({ code: fund.code, name: fund.name, dataProvider: fund.dataProvider, category: "SYSTEM", reason: `TDCC_HAS_REAL_NAV_${row.nav}_DATED_${row.navDate}_NOT_INGESTED`, checkedAt });
        }
      }
    }
  }

  // 2026-10-21（使用者核准，幣別修正後新增）: 每日幣別健康檢查，兩層防呆。
  // (a) 格式檢查：核心母體（tdcc-offshore + null provider）裡 currency 不是三碼大寫ISO代碼——
  //     這次 76+3 檔中文幣別就是這樣被發現的，往後任何一次批次更新或新上市基金建立如果又漏了
  //     某個幣別對應，隔天這裡就會抓到，不用再等人工抽查。
  // (b) 官方資料比對：拿當天的 TDCC dataset 3-2（境外）與 SITCA CSV（境內，沿用上面已經抓過的
  //     sitcaCsvRows，不重複呼叫）跟 funds.currency 比對，抓「格式正確但幣別本身跟官方不一致」
  //     （例如新基金被用錯的幣別建立）。有界：只比對核心母體裡找得到官方幣別的基金。
  const currencyFormatCheck = await checkCoreUniverseFundCurrencyFormat(query);
  const currencyOfficialSamples: FundCurrencyOfficialSample[] = [];
  {
    const coreUniverseCurrencyRows = await query(
      `SELECT code, currency, data_provider FROM funds WHERE (data_provider = 'tdcc-offshore' OR data_provider IS NULL) AND code IS NOT NULL`,
      [],
    );
    // SITCA 側：沿用上面已經抓過的 sitcaCsvRows（幣別在第11欄，index 10；基金統編在第4欄 index 3）。
    const sitcaIsoByCode = new Map<string, string>();
    if (sitcaCsvRows) for (const cols of sitcaCsvRows) if (cols.length >= 11 && cols[3] && cols[10]) sitcaIsoByCode.set(cols[3], cols[10].trim());
    // TDCC 側：用同一份 dataset 3-2（跟核備名單比對共用一次 fetch，有15秒逾時、best-effort）。
    const tdccIsoByCode = new Map<string, string>();
    try {
      const res = await fetch("https://opendata.tdcc.com.tw/getOD.ashx?id=3-2", { signal: AbortSignal.timeout(15_000) });
      if (res.ok) {
        const text = (await res.text()).replace(/^﻿/, "");
        const lines = text.split(/\r?\n/).filter(Boolean);
        const header = lines[0].split(",");
        const codeIdx = header.indexOf("基金代碼");
        const curIdx = header.indexOf("計價幣別");
        for (let i = 1; i < lines.length; i++) {
          const cols = lines[i].split(",");
          const raw = cols[curIdx];
          const iso = raw ? mapTdccCurrencyToIso(raw) : null;
          if (cols[codeIdx] && iso) tdccIsoByCode.set(cols[codeIdx], iso);
        }
      }
    } catch {
      // best-effort only -- missing TDCC data this run just means fewer samples, never blocks the report.
    }
    for (const row of coreUniverseCurrencyRows as { code: string; currency: string | null; data_provider: string | null }[]) {
      if (!isValidIsoCurrency(row.currency)) continue; // format/registry violations already covered by currencyFormatCheck above
      const officialIso = row.data_provider === "tdcc-offshore" ? tdccIsoByCode.get(row.code) : sitcaIsoByCode.get(row.code);
      if (officialIso) currencyOfficialSamples.push({ code: row.code, dbCurrency: row.currency, officialIsoCurrency: officialIso, source: row.data_provider === "tdcc-offshore" ? "TDCC" : "SITCA" });
    }
  }
  const currencyOfficialCheck = evaluateFundCurrencyOfficialConsistency(currencyOfficialSamples);

  // 2026-10-21（使用者核准）: 原本data_provider='yahoo'的6,714筆（+MoneyDJ 2筆）中文幣別只用
  // 一個非異常的count追蹤，等使用者核准後才升級——現在已經核准並執行修正（備份表
  // funds_currency_backup_yahoo_20261021），checkCoreUniverseFundCurrencyFormat的範圍也已經
  // 擴大到全表，這個獨立的count不再需要，由上面那個全表檢查統一負責。

  // 2026-10-21（使用者核准，部署前必改第3點）: lib/yahoo/fundIngest.ts的三個呼叫方
  // （yahoo-fund、yahoo-fund-full-sweep、yahoo-fund-enrich-repair，job_id都以YAHOO_FUND開頭）
  // 現在幣別轉換不出來時會回報currency_unresolved_count/currency_unresolved_symbols到run
  // log的details裡——這裡把最近24小時內這幾個job的這個數字加總，>0就算SYSTEM異常，確保不會
  // 又像6,716筆那次一樣，問題存在很久都沒人發現。
  const yahooFundCurrencyUnresolvedRows = await query(
    `SELECT job_id, details FROM production_scheduler_runs
     WHERE job_id LIKE 'YAHOO_FUND%' AND started_at >= now() - interval '24 hours'
     ORDER BY started_at DESC`,
    [],
  );
  let yahooFundCurrencyUnresolvedTotal = 0;
  const yahooFundCurrencyUnresolvedSamples: { jobId: string; symbol: string; rawCurrency: string | null }[] = [];
  for (const row of yahooFundCurrencyUnresolvedRows as { job_id: string; details: any }[]) {
    yahooFundCurrencyUnresolvedTotal += row.details?.currency_unresolved_count ?? 0;
    for (const s of row.details?.currency_unresolved_symbols ?? []) {
      if (yahooFundCurrencyUnresolvedSamples.length < 20) yahooFundCurrencyUnresolvedSamples.push({ jobId: row.job_id, symbol: s.symbol, rawCurrency: s.rawCurrency ?? null });
    }
  }

  // 2026-10-21（使用者核准，不准猜測幣別）: newFundListingDetection.ts 現在遇到無法對應成合法ISO
  // 代碼的幣別時完全不建立那筆 funds 列（lib/cron/newFundListingDetection.ts 的
  // skippedInvalidCurrency），而不是像之前那樣退回預設值掩蓋掉——但「不猜」不等於「沒事」，這裡
  // 把最近一次 CLOUD_NEW_FUND_LISTING_DETECTION 執行記錄下的 skippedInvalidCurrency 撈出來當異常，
  // 確保它不會被靜默吞掉。
  const newFundSkippedCurrencyRows = await query(
    `SELECT details FROM production_scheduler_runs WHERE job_id = 'CLOUD_NEW_FUND_LISTING_DETECTION' AND started_at >= now() - interval '24 hours' ORDER BY started_at DESC LIMIT 1`,
    [],
  );
  const newFundSkippedCurrency: { taxId: string; name: string; rawCurrency: string | null; side: "DOMESTIC" | "OFFSHORE" }[] = [];
  // 2026-10-21（使用者核准，第一優先修正第3、5項）: 單筆fund.create()失敗（createFailures）或
  // ISIN已存在但名稱比對判定缺漏（skippedIsinConflict）都要列為SYSTEM異常，不能只靠「整次run
  // 有沒有FAILED」這種粗粒度的checkPipelineRunLog——一次run即使最終COMMITTED，裡面某幾筆
  // createFailures仍然代表真實資料缺口。
  const newFundCreateFailures: { taxId: string; name: string; error: string; side: "DOMESTIC" | "OFFSHORE" }[] = [];
  const newFundIsinConflicts: { taxId: string; name: string; isin: string; existingName: string; existingCode: string | null; side: "DOMESTIC" | "OFFSHORE" }[] = [];
  const latestNewFundDetails = newFundSkippedCurrencyRows[0]?.details as {
    domestic?: { skippedInvalidCurrency?: any[]; createFailures?: any[]; skippedIsinConflict?: any[] };
    offshore?: { skippedInvalidCurrency?: any[]; createFailures?: any[]; skippedIsinConflict?: any[] };
  } | undefined;
  if (latestNewFundDetails) {
    for (const r of latestNewFundDetails.domestic?.skippedInvalidCurrency ?? []) newFundSkippedCurrency.push({ ...r, side: "DOMESTIC" });
    for (const r of latestNewFundDetails.offshore?.skippedInvalidCurrency ?? []) newFundSkippedCurrency.push({ ...r, side: "OFFSHORE" });
    for (const r of latestNewFundDetails.domestic?.createFailures ?? []) newFundCreateFailures.push({ ...r, side: "DOMESTIC" });
    for (const r of latestNewFundDetails.offshore?.createFailures ?? []) newFundCreateFailures.push({ ...r, side: "OFFSHORE" });
    for (const r of latestNewFundDetails.domestic?.skippedIsinConflict ?? []) newFundIsinConflicts.push({ ...r, side: "DOMESTIC" });
    for (const r of latestNewFundDetails.offshore?.skippedIsinConflict ?? []) newFundIsinConflicts.push({ ...r, side: "OFFSHORE" });
  }

  // 2026-10-21（使用者核准）: core_universe_etf 15 檔缺口（今天查時剩 13 檔）——VERIFIED 逐檔直接
  // 打 Yahoo Chart API 查證，全部是美股/那斯達克上市的小型主題型 ETF（ProShares、Bitwise、
  // American Century 等發行的冷門主題基金），Yahoo 自己對這些近期交易日的資料也是 null 或完全
  // 查無結果（量太小、Yahoo 自己資料就缺），不是我方排程的 bug。跟上面 core_universe_fund 同一套
  // 證據紀律：用同一支 fetchYahooChartPeriod（CLOUD_ETF_PRICE 用的那支），只查最近 5 天，Yahoo
  // 回應裡最後一筆有收盤價就算「來源端其實有資料、我方沒抓到」=SYSTEM；Yahoo 本身也查不到/全是
  // null 才算 EXTERNAL_DELAY。有界：最多查 8 檔、最多花 30 秒。
  const coreUniverseEtfGapRows = await checkCoreUniverseEtfGapDetail(query, 4);
  // 2026-10-31（使用者核准，3天內驗證完）: VERIFIED缺口54檔、每天只查8檔要7天才驗證得完。
  // 提高到20檔/60秒，54/20≈3天內可以查完；仍遠低於120_000ms的整體累計上限（見下面迴圈內的
  // 第三個條件）跟maxDuration=180s。
  const CORE_ETF_GAP_VERIFY_MAX_ITEMS = 20;
  const CORE_ETF_GAP_VERIFY_MAX_ELAPSED_MS = 60_000;
  const coreUniverseEtfGapWithEvidence: Array<{
    code: string; name: string; category: "SYSTEM" | "EXTERNAL_DELAY"; reason: string; checkedAt: string;
  }> = [];
  {
    const verifyStartedMs = Date.now();
    for (const etf of coreUniverseEtfGapRows) {
      const checkedAt = new Date().toISOString();
      // Bounded against BOTH this check's own small slice (CORE_ETF_GAP_VERIFY_MAX_ELAPSED_MS) AND
      // the overall route clock (startedMs) -- this check runs before the existing active-ETF (100s)
      // and Yahoo-TW (40s) budgets, which are themselves measured from the same startedMs and will
      // adapt downward automatically, but this guard keeps this check itself from being the one that
      // eats into maxDuration=180 if a slow Yahoo response stalls it.
      // 2026-10-31（使用者核准）: NOT_VERIFIED_BUDGET_EXHAUSTED原本標SYSTEM，但「預算不夠、沒
      // 驗證到」不等於「確認壞了」——沒有證據支持SYSTEM這個強判斷，改成EXTERNAL_DELAY（跟「來源
      // 端沒有新資料」同一個「還不能確定是我方問題」的精神），同一個改動套用到下面ETF_HISTORY_GAP
      // 跟activeEtfGap兩處同樣寫法。
      if (coreUniverseEtfGapWithEvidence.length >= CORE_ETF_GAP_VERIFY_MAX_ITEMS || Date.now() - verifyStartedMs > CORE_ETF_GAP_VERIFY_MAX_ELAPSED_MS || Date.now() - startedMs > 120_000) {
        coreUniverseEtfGapWithEvidence.push({ code: etf.code, name: etf.name, category: "EXTERNAL_DELAY", reason: "NOT_VERIFIED_BUDGET_EXHAUSTED", checkedAt });
        continue;
      }
      try {
        const symbol = etf.dataSource ?? etf.code;
        const period2 = Math.floor(Date.now() / 1000);
        const period1 = period2 - 5 * 24 * 60 * 60;
        const chart = await fetchYahooChartPeriod(symbol, period1, period2);
        const latestRealClose = chart?.candles.filter((c) => c.close != null).at(-1);
        if (latestRealClose) {
          coreUniverseEtfGapWithEvidence.push({ code: etf.code, name: etf.name, category: "SYSTEM", reason: `YAHOO_HAS_DATA_AS_OF_${latestRealClose.date.toISOString().slice(0, 10)}_NOT_INGESTED`, checkedAt });
        } else {
          coreUniverseEtfGapWithEvidence.push({ code: etf.code, name: etf.name, category: "EXTERNAL_DELAY", reason: chart ? "YAHOO_RETURNED_NO_REAL_CLOSE_IN_LAST_5D" : "YAHOO_CHART_NULL", checkedAt });
        }
      } catch (e) {
        coreUniverseEtfGapWithEvidence.push({ code: etf.code, name: etf.name, category: "SYSTEM", reason: `VERIFY_FAILED: ${e instanceof Error ? e.message : String(e)}`, checkedAt });
      }
    }
  }

  // 2026-10-29（使用者核准，第三項：「Yahoo本身沒更新」寫成自動規則）: ETF_HISTORY_GAP原本只
  // 回報一個數字，不知道是我方排程壞了還是Yahoo自己沒更新。同一套coreUniverseEtfGap的證據紀律：
  // 即時查Yahoo該ETF最近5天的真實收盤，Yahoo比我們自己最新一筆還新=SYSTEM（代表來源有、我方沒
  // 抓到）；Yahoo跟我們一樣舊或更舊=EXTERNAL_DELAY（來源端自己沒更新，附Yahoo查到的日期當證據）。
  // 有界：最多查8檔、最多花20秒，不讓這個新步驟把整個路由拖過maxDuration=180。
  const ETF_HISTORY_GAP_VERIFY_MAX_ITEMS = 8;
  const ETF_HISTORY_GAP_VERIFY_MAX_ELAPSED_MS = 20_000;
  const etfHistoryGapWithEvidence: Array<{ code: string; name: string; category: "SYSTEM" | "EXTERNAL_DELAY"; reason: string; checkedAt: string }> = [];
  {
    const verifyStartedMs = Date.now();
    for (const etf of etfHistoryGapDetailRows) {
      const checkedAt = new Date().toISOString();
      if (etfHistoryGapWithEvidence.length >= ETF_HISTORY_GAP_VERIFY_MAX_ITEMS || Date.now() - verifyStartedMs > ETF_HISTORY_GAP_VERIFY_MAX_ELAPSED_MS || Date.now() - startedMs > 150_000) {
        etfHistoryGapWithEvidence.push({ code: etf.code, name: etf.name, category: "EXTERNAL_DELAY", reason: "NOT_VERIFIED_BUDGET_EXHAUSTED", checkedAt });
        continue;
      }
      try {
        const symbol = etf.dataSource ?? etf.code;
        const period2 = Math.floor(Date.now() / 1000);
        const period1 = period2 - 5 * 24 * 60 * 60;
        const chart = await fetchYahooChartPeriod(symbol, period1, period2);
        const latestRealClose = chart?.candles.filter((c) => c.close != null).at(-1);
        const ownLatestIso = new Date(etf.ownLatestDate).toISOString().slice(0, 10);
        if (latestRealClose && latestRealClose.date.toISOString().slice(0, 10) > ownLatestIso) {
          etfHistoryGapWithEvidence.push({ code: etf.code, name: etf.name, category: "SYSTEM", reason: `YAHOO_HAS_DATA_AS_OF_${latestRealClose.date.toISOString().slice(0, 10)}_NOT_INGESTED(own=${ownLatestIso})`, checkedAt });
        } else {
          etfHistoryGapWithEvidence.push({ code: etf.code, name: etf.name, category: "EXTERNAL_DELAY", reason: latestRealClose ? `YAHOO_LATEST_${latestRealClose.date.toISOString().slice(0, 10)}_SAME_OR_OLDER_THAN_OURS(own=${ownLatestIso})` : "YAHOO_RETURNED_NO_REAL_CLOSE_IN_LAST_5D", checkedAt });
        }
      } catch (e) {
        etfHistoryGapWithEvidence.push({ code: etf.code, name: etf.name, category: "SYSTEM", reason: `VERIFY_FAILED: ${e instanceof Error ? e.message : String(e)}`, checkedAt });
      }
    }
  }

  // 2026-10-20（使用者訂立）: 對缺資料/過期的主動式 ETF，即時打一次該投信官網，記錄「官網當下
  // 顯示的最新資料日期」跟「查詢時間」當證據——只有官網自己的最新日期確實還是舊的，才能標
  // EXTERNAL_DELAY；查不到、查詢本身失敗、或官網其實已經有更新資料（代表是我方排程沒抓到），
  // 一律維持 SYSTEM（預設值，不確定就算系統問題）。有界：最多查 5 檔、最多花 100 秒，避免這個
  //新步驟自己又把整個路由拖到逾時（同一套紀律跟上面的 YAHOO_TW_CHECK_MAX_ELAPSED_MS 一樣）。
  const activeEtfGapWithEvidence: Array<{
    code: string; name: string; provider: string; lastDataDate: string | null;
    category: "SYSTEM" | "EXTERNAL_DELAY"; checkedAt?: string; officialLatestDate?: string | null; verifyNote?: string;
  }> = [];
  for (const item of activeEtfOfficialHoldings.missingOrStale) {
    const idx = activeEtfGapWithEvidence.length;
    if (idx >= ACTIVE_ETF_VERIFY_MAX_ITEMS || Date.now() - startedMs > ACTIVE_ETF_VERIFY_MAX_ELAPSED_MS) {
      activeEtfGapWithEvidence.push({ ...item, category: "EXTERNAL_DELAY", verifyNote: "NOT_VERIFIED_BUDGET_EXHAUSTED" });
      continue;
    }
    const adapter = resolveActiveEtfAdapter(item.name, item.provider);
    if (!adapter) {
      activeEtfGapWithEvidence.push({ ...item, category: "SYSTEM", verifyNote: "NO_ADAPTER_RESOLVED" });
      continue;
    }
    const checkedAt = new Date().toISOString();
    try {
      // 2026-11-03 VERIFIED：00980D這天的verifyNote是"VERIFY_FAILED: ABORTED"——不是上一輪修過的
      // chromium/bin打包問題（那是直接找不到binary，這次有真的啟動Puppeteer），單純是15秒對冷啟動
      // 的無伺服器環境+真的開一次瀏覽器渲染官網頁面偶爾太緊；VERIFIED同一天ETF_OFFICIAL_HOLDINGS:AB
      // 這支真正的排程本身連續COMPLETED、00980D的holdings資料本身是新的(2026-10-30)，問題只在這個
      // 驗證探針自己的逾時、不是資料落後。2026-11-04（使用者核准）：25秒放寬後VERIFIED同一天還是
      // 卡在ABORTED（本機實測這個頁面光是chromium冷啟動+導覽就可能超過25秒），再放寬到45秒；
      // ACTIVE_ETF_VERIFY_MAX_ELAPSED_MS（整個驗證步驟的100秒共用預算）跟route本身maxDuration
      // =180秒都沒有動，所以單檔變慢頂多讓後面幾檔提早變成NOT_VERIFIED_BUDGET_EXHAUSTED，不會讓
      // 整支route逾時。adapter（lib/etf-holdings-engine/adapters/ab.ts）本身也已經補上每個階段
      // （瀏覽器啟動/開分頁/goto/等待渲染/抓表格)的耗時，就算這次還是ABORTED，verifyNote裡的
      // error訊息也會帶出「卡在哪個階段之後、那個階段花了多久」，不會只看到"ABORTED"。
      // 2026-11-05（VERIFIED，修正連續3天的SYSTEM誤報）: CTBC adapter一律要求明確日期，傳
      // undefined會直接擲出CTBC_DATE_REQUIRED_<code>——不是官網真的沒有更新，是這支驗證探針自己
      // 沒給日期，被誤判成SYSTEM。改用跟etf-official-holdings route.ts完全同一套
      // resolveCtbcLatestDate向前探測邏輯（已移到lib/etf-holdings-engine/adapters/ctbc.ts給兩邊共用），
      // 探測預算控制在剩餘驗證步驟秒數內，不會讓整個驗證步驟超支。
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 45_000);
      const resolvedDate = adapter.issuer === "CTBC"
        ? await resolveCtbcLatestDate(Date.now() + 15_000, 8_000).catch(() => undefined)
        : undefined;
      const snap = await adapter.fetchSnapshot(item.code, resolvedDate, controller.signal).finally(() => clearTimeout(timer));
      const officialLatestDate = snap.dataDate;
      const stillOld = !!officialLatestDate && (!item.lastDataDate || officialLatestDate <= item.lastDataDate);
      if (stillOld) {
        activeEtfGapWithEvidence.push({ ...item, category: "EXTERNAL_DELAY", checkedAt, officialLatestDate });
      } else {
        // 官網其實有更新的資料，我方排程沒抓到——這是我方系統問題，不是外部延遲。
        activeEtfGapWithEvidence.push({ ...item, category: "SYSTEM", checkedAt, officialLatestDate, verifyNote: "OFFICIAL_SITE_HAS_NEWER_DATA_NOT_YET_INGESTED" });
      }
    } catch (e) {
      activeEtfGapWithEvidence.push({ ...item, category: "SYSTEM", checkedAt, verifyNote: `VERIFY_FAILED: ${e instanceof Error ? e.message : String(e)}` });
    }
  }

  // 2026-10-13 QA-round-1 addition: 3 random TWD-listed ETFs, our stored return_1y vs Yahoo奇摩's own
  // displayed value (docs/specs/yahoo-return-discrepancy.md) -- catches a parser regression (e.g. a
  // Yahoo奇摩 page redesign) or a sudden, large data error, not the few-point drift that's expected
  // and already documented. Requests are sequential with a 3s+ gap (same courtesy as the offshore NAV
  // fetcher) and a 401/403/429 aborts the remaining samples for today rather than hammering Yahoo.
  const sampleRows = await prisma.$queryRawUnsafe<Array<{ code: string; data_source: string; return_1y: number | null }>>(
    `SELECT code, data_source, return_1y FROM etfs WHERE is_active = true AND currency = 'TWD' AND data_source IS NOT NULL ORDER BY random() LIMIT 3`,
  );
  const yahooTwSamples: YahooTwReturnSample[] = [];
  for (const row of sampleRows) {
    if (Date.now() - startedMs > YAHOO_TW_CHECK_MAX_ELAPSED_MS) {
      yahooTwSamples.push({ code: row.code, ourReturn1y: row.return_1y, yahooTwReturn1y: null, fetchFailed: true });
      break; // already spent too long on this check this run -- stop before risking the whole route
    }
    try {
      // 2026-10-21 夜間（使用者核准）: 原本perf===null（乾淨地拿不到資料，不是rate-limit/exception
      // 那種要整批中止的情況）直接算fetchFailed，沒有重試——VERIFIED今晚00752就是這樣被標成異常，
      // 但這類單次抓取失敗往往是Yahoo奇摩那次請求剛好逾時/暫時性問題，不是真的資料不存在。加一次
      // 重試（等3秒、同一支symbol再試一次），重試後還是null才真的算fetchFailed。
      let perf = await fetchYahooTwPerformance(row.data_source);
      let retried = false;
      if (perf === null && Date.now() - startedMs <= YAHOO_TW_CHECK_MAX_ELAPSED_MS) {
        await new Promise((r) => setTimeout(r, 3000));
        perf = await fetchYahooTwPerformance(row.data_source);
        retried = true;
      }
      yahooTwSamples.push({ code: row.code, ourReturn1y: row.return_1y, yahooTwReturn1y: perf?.navReturn.y1 ?? null, fetchFailed: perf === null, retried });
    } catch {
      yahooTwSamples.push({ code: row.code, ourReturn1y: row.return_1y, yahooTwReturn1y: null, fetchFailed: true });
      break; // rate-limited or similar -- stop hitting Yahoo for the rest of today's sample
    }
    await new Promise((r) => setTimeout(r, 3200));
  }
  const yahooTwCheck = evaluateYahooTwReturnConsistency(yahooTwSamples);

  // Weekend list item 6: cross-check our Yahoo-sourced WTI/Natural Gas closes against FRED's own
  // published spot series. Uses FRED's public, keyless CSV endpoint (fredgraph.csv) instead of the
  // api_key-gated JSON endpoint -- 2026-10-21（使用者核准）: FRED_API_KEY is not set in Vercel
  // production (confirmed via `vercel env ls production`), and this endpoint needs no key at all,
  // so the cross-check no longer depends on that env var being configured anywhere.
  const fredRoots: Array<{ label: FredCommoditySample["label"]; rootId: string; ourSymbol: string; fredSeriesId: string }> = [
    { label: "WTI_CRUDE", rootId: "ceebeb1f-3616-4d38-ab85-a7de76455d9a", ourSymbol: "CL=F", fredSeriesId: "DCOILWTICO" },
    { label: "NATURAL_GAS", rootId: "8c9966ab-8e29-43bc-a4ff-e908fef9b2c2", ourSymbol: "NG=F", fredSeriesId: "DHHNGSP" },
  ];
  const fredSamples: FredCommoditySample[] = await Promise.all(
    fredRoots.map(async (r): Promise<FredCommoditySample> => {
      const ourRow = (await prisma.$queryRawUnsafe<Array<{ observed_date: string; close: string }>>(
        `SELECT observed_date::text, close::text FROM futures_root_market_observations WHERE root_id = $1::uuid ORDER BY observed_date DESC LIMIT 1`,
        r.rootId,
      ))[0];
      const base = { label: r.label, ourSymbol: r.ourSymbol, fredSeriesId: r.fredSeriesId, ourDate: ourRow?.observed_date ?? null, ourClose: ourRow ? Number(ourRow.close) : null };
      // 抓取失敗時同一次執行內重試，最多 3 次、間隔遞增（1s/2s/4s），降低外部來源偶發性逾時/限流
      // 被誤判成「資料異常」的機率；3 次都失敗才真的記為 fetchFailed。
      const MAX_ATTEMPTS = 3;
      for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        try {
          const url = new URL("https://fred.stlouisfed.org/graph/fredgraph.csv");
          url.searchParams.set("id", r.fredSeriesId);
          const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
          if (!res.ok) throw new Error(`FRED_HTTP_${res.status}`);
          const csv = await res.text();
          // 2026-10-21 23:20 夜間dry-run發現：FRED在「排定維護」期間仍回HTTP 200，但內容是
          // maintenance頁面的HTML，不是CSV（VERIFIED直接curl該URL看到"Site Maintenance"頁面）。
          // 原本沒驗證內容格式，把HTML某一行當CSV硬切，巧合切出"date"="    <link href=...Open+
          // Sans:300,400,700..."、"value"=400，被當成真實數值，誤報WTI/天然氣跟FRED差75%~99%。
          // 現在明確驗證內容確實是CSV（不是HTML），而且日期欄位必須是YYYY-MM-DD格式，不是CSV或
          // 格式不對的內容一律當成fetchFailed，不再硬解析。
          if (csv.trimStart().startsWith("<")) throw new Error("FRED_RESPONSE_NOT_CSV_LIKELY_MAINTENANCE_PAGE");
          const lines = csv.trim().split("\n").slice(1); // drop header row ("DATE,<series_id>")
          let obs: { date: string; value: string } | null = null;
          for (let i = lines.length - 1; i >= 0; i--) {
            const [date, value] = lines[i].split(",");
            if (date && /^\d{4}-\d{2}-\d{2}$/.test(date) && value && value !== ".") {
              obs = { date, value };
              break;
            }
          }
          const value = obs ? Number(obs.value) : null;
          if (value === null || Number.isNaN(value)) throw new Error("FRED_NO_VALUE");
          return { ...base, fredDate: obs!.date, fredValue: value, fetchFailed: false };
        } catch {
          if (attempt === MAX_ATTEMPTS) return { ...base, fredDate: null, fredValue: null, fetchFailed: true };
          await new Promise((resolve) => setTimeout(resolve, 1000 * 2 ** (attempt - 1)));
        }
      }
      return { ...base, fredDate: null, fredValue: null, fetchFailed: true };
    }),
  );
  const fredCommodityCheck = evaluateFredCommodityConsistency(fredSamples);

  // 2026-10-25（使用者核准定案）: 每天抽查OFFSHORE_DIVIDEND_TDCC_WRITE寫入的紀錄，跟TDCC CSV
  // 現在的值重新比對一次——不是重新驗證TDCC這個官方來源本身（已經人工抽查過2筆跟總代理官網
  // 完全一致），是抓「我們寫入之後，來源被更正、或我們寫入當下就有誤」這種情況。抽最近寫入的
  // 10筆（不是全部641筆，避免每天都重算整批）。
  let tdccDividendCheck = { samples: [] as TdccDividendSample[], mismatches: [] as TdccDividendSample[], anomaly: false };
  try {
    const recentRows = await prisma.$queryRawUnsafe<Array<{ isin: string; ex_date: string; distribution_amount: string; distribution_currency: string }>>(
      `SELECT f.isin, d.ex_date::text, d.distribution_amount::text, d.distribution_currency
         FROM fund_distribution_observations d JOIN funds f ON f.id = d.fund_id
        WHERE d.source = $1
        ORDER BY d.created_at DESC LIMIT 10`,
      TDCC_DIVIDEND_SOURCE,
    );
    if (recentRows.length > 0) {
      const csvRows = await fetchTdccOffshoreDividendCsv();
      const csvByKey = new Map(csvRows.map((r) => [`${r.isin}|${r.exDate}`, r]));
      const tdccSamples: TdccDividendSample[] = recentRows.map((r) => {
        const csv = csvByKey.get(`${r.isin}|${r.ex_date}`);
        return {
          fundCode: r.isin, exDate: r.ex_date,
          ourAmount: Number(r.distribution_amount), ourCurrency: r.distribution_currency,
          tdccAmount: csv ? Number(csv.amountPerUnit) : null, tdccCurrency: csv ? csv.currency : null,
          fetchFailed: false,
        };
      });
      tdccDividendCheck = evaluateTdccDividendConsistency(tdccSamples);
    }
  } catch (e) {
    tdccDividendCheck = { samples: [], mismatches: [{ fundCode: "FETCH_ERROR", exDate: "", ourAmount: null, tdccAmount: null, ourCurrency: null, tdccCurrency: null, fetchFailed: true }], anomaly: true };
  }

  // 2026-10-20（使用者訂立）: 每個異常都要分類成 SYSTEM（必須為 0）或 EXTERNAL_DELAY（只有
  // 在「實際查看來源網站、確認對方尚未公布」且附上查證時間與結果時才可以歸類，且只在分類當下
  // 真的做了這個查證）。目前沒有任何一種異常類型內建「自動查證來源網站、記錄查證時間與結果」
  // 的機制（BENIGN_ERROR_PATTERNS 那套只排除「來源明確回報沒有資料」這種已知良性錯誤，不等於
  // 「已查證是外部延遲」），所以依照使用者「不確定就一律算系統問題」的規則，這裡每一項都先標
  // SYSTEM——之後如果要讓某個檢查項目真正支援 EXTERNAL_DELAY，必須在那個檢查裡加上即時查證來源
  // 網站的程式碼，並把查證時間/結果一起寫進這個 category 欄位旁邊，不能只是改這裡的預設值。
  const SYSTEM_CATEGORY = "SYSTEM" as const;
  const anomalies = [
    // 2026-11-02（使用者核准）: 只有CLOUD_MONEYDJ_FUND這種已經在checks.ts用證據（error訊息比對
    // HTTP_429/403）查證過的job，才會有externalBlock不是null——有的話代表這次PARTIAL/FAILED是
    // 對方拒絕存取，不是我方程式問題，category改EXTERNAL_DELAY並附上拒絕原因、最後被擋時間、
    // 連續被擋天數；externalBlock是null（包含「沒有登記pattern的job」跟「這個job確實有不符合
    // pattern的其他錯誤」兩種情況）維持原本的SYSTEM，不隱藏任何真正的程式問題。
    ...pipelineHealth.filter((p) => p.anomaly).map((p) => p.externalBlock
      ? { type: "PIPELINE", category: "EXTERNAL_DELAY" as const, jobId: p.jobId, reasons: p.anomalyReasons, externalBlockReason: p.externalBlock.reason, lastBlockedAt: p.externalBlock.lastBlockedAt, consecutiveDaysBlocked: p.externalBlock.consecutiveDaysBlocked }
      : { type: "PIPELINE", category: SYSTEM_CATEGORY, jobId: p.jobId, reasons: p.anomalyReasons }),
    // 2026-12-01（功能與數據完整度總盤點 第7項）: 跟上面checkPipelineRunLog是互補、不是取代——
    // 上面只查RUN_LOG_PIPELINES手動清單裡的job，這裡是全部job_id通用的「持續多次失敗率偏高」
    // 掃描，兩者可能同時列出同一個job（代表這個job兩邊都確認異常），不去重，讓使用者看到完整
    // 證據。
    ...jobSuccessRateAnomalies.map((a) => ({
      type: "JOB_SUSTAINED_LOW_SUCCESS_RATE", category: SYSTEM_CATEGORY, jobId: a.jobId,
      windowRuns: a.windowRuns, avgSuccessRatePct: a.avgSuccessRatePct, worstRunSuccessRatePct: a.worstRunSuccessRatePct, lastRunAt: a.lastRunAt,
    })),
    ...[stockFreshness, domesticFundFreshness, fxMetricsFreshness, moneyMarketFreshness, globalIndexFreshness].filter((f) => f.anomaly).map((f) => ({ type: "FRESHNESS", category: SYSTEM_CATEGORY, label: f.label, reason: f.anomalyReason })),
    ...(etfDataSourceGap.anomaly ? [{ type: "ETF_DATA_SOURCE_GAP", category: SYSTEM_CATEGORY, newCodes: etfDataSourceGap.newCodes }] : []),
    ...(decommissionedJobReactivated ? [{ type: "OUT_OF_SCOPE_JOB_REACTIVATED", category: SYSTEM_CATEGORY, rows: decommissionedRows }] : []),
    ...(retailRestrictedDropped ? [{ type: "RETAIL_RESTRICTED_ETF_COUNT_DROPPED", category: SYSTEM_CATEGORY, currentCount: retailRestrictedCount, minBaseline: RETAIL_RESTRICTED_MIN_BASELINE }] : []),
    // 跟core_universe_etf同一套紀律：每檔都已經用上面的即時Yahoo查證分好SYSTEM/EXTERNAL_DELAY，
    // 這裡依分類拆成最多兩筆，而不是整批通通算SYSTEM。
    ...(etfHistoryGapWithEvidence.some((e) => e.category === SYSTEM_CATEGORY)
      ? [{ type: "ETF_HISTORY_GAP", category: SYSTEM_CATEGORY, gapCount: etfHistoryGapCount, items: etfHistoryGapWithEvidence.filter((e) => e.category === SYSTEM_CATEGORY) }]
      : []),
    ...(etfHistoryGapWithEvidence.some((e) => e.category === "EXTERNAL_DELAY")
      ? [{ type: "ETF_HISTORY_GAP", category: "EXTERNAL_DELAY" as const, gapCount: etfHistoryGapCount, items: etfHistoryGapWithEvidence.filter((e) => e.category === "EXTERNAL_DELAY") }]
      : []),
    ...(twMarketWideGap ? [{ type: "TW_EXCHANGE_WIDE_DATA_GAP", category: SYSTEM_CATEGORY, ...twMarketWideGap }] : []),
    // 每檔都已經用上面的即時查證分好 SYSTEM / EXTERNAL_DELAY，這裡依分類拆成最多兩筆，而不是
    // 整批套同一個分類——有證據（checkedAt/officialLatestDate）支持才會出現在 EXTERNAL_DELAY 那筆。
    ...(activeEtfGapWithEvidence.some((e) => e.category === SYSTEM_CATEGORY)
      ? [{ type: "ACTIVE_ETF_OFFICIAL_HOLDINGS_GAP", category: SYSTEM_CATEGORY, items: activeEtfGapWithEvidence.filter((e) => e.category === SYSTEM_CATEGORY) }]
      : []),
    ...(activeEtfGapWithEvidence.some((e) => e.category === "EXTERNAL_DELAY")
      ? [{ type: "ACTIVE_ETF_OFFICIAL_HOLDINGS_GAP", category: "EXTERNAL_DELAY" as const, items: activeEtfGapWithEvidence.filter((e) => e.category === "EXTERNAL_DELAY") }]
      : []),
    ...(localScheduleReporting.anomaly ? [{ type: "LOCAL_SCHEDULE_NOT_REPORTED", category: SYSTEM_CATEGORY, missing: localScheduleReporting.missing }] : []),
    ...(stockTechnicalLag.anomaly ? [{ type: "STOCK_TECHNICAL_LAG", category: SYSTEM_CATEGORY, laggingCount: stockTechnicalLag.laggingCount, sample: stockTechnicalLag.laggingSample, consecutiveDays: stockTechnicalLagConsecutiveDays }] : []),
    ...(stockTechnicalSevereLag.anomaly ? [{ type: "STOCK_TECHNICAL_SEVERE_LAG", category: SYSTEM_CATEGORY, laggingCount: stockTechnicalSevereLag.laggingCount, thresholdTradingDays: stockTechnicalSevereLag.thresholdTradingDays, byCountrySample: stockTechnicalSevereLag.byCountrySample, sample: stockTechnicalSevereLag.laggingSample }] : []),
    ...(fundHoldingsLag.anomaly ? [{ type: "FUND_HOLDINGS_LAG", category: SYSTEM_CATEGORY, coveragePct: fundHoldingsLag.coveragePct, laggingCount: fundHoldingsLag.laggingCount, sample: fundHoldingsLag.laggingSample }] : []),
    // 2026-10-31（使用者核准）: 單純抓取失敗(fetchFailed，例如009812這種偶發429/逾時)跟真正數值
    // 分歧分開分類——前者是來源暫時連不上，算EXTERNAL_DELAY；後者才是真的SYSTEM異常。
    ...(yahooTwCheck.valueMismatches.length > 0 ? [{ type: "YAHOO_TW_RETURN_MISMATCH", category: SYSTEM_CATEGORY, mismatches: yahooTwCheck.valueMismatches }] : []),
    ...(yahooTwCheck.fetchFailures.length > 0 ? [{ type: "YAHOO_TW_RETURN_FETCH_FAILED", category: "EXTERNAL_DELAY" as const, mismatches: yahooTwCheck.fetchFailures }] : []),
    ...(fredCommodityCheck.anomaly ? [{ type: "FRED_COMMODITY_MISMATCH", category: SYSTEM_CATEGORY, mismatches: fredCommodityCheck.mismatches }] : []),
    ...(tdccDividendCheck.anomaly ? [{ type: "TDCC_DIVIDEND_MISMATCH", category: SYSTEM_CATEGORY, mismatches: tdccDividendCheck.mismatches }] : []),
    // core_universe_fund 的缺口現在有即時證據分類（見上面 coreUniverseFundGapWithEvidence），不
    // 再用這裡的籠統 COVERAGE 寫法；其他覆蓋率檢查（包含 core_universe_etf，還沒做證據查證）
    // 維持原本行為。
    ...coverage.filter((c) => c.anomaly && c.label !== "core_universe_fund" && c.label !== "core_universe_etf").map((c) => ({ type: "COVERAGE", category: SYSTEM_CATEGORY, label: c.label, reason: c.anomalyReason })),
    ...(coreUniverseFundGapWithEvidence.some((e) => e.category === SYSTEM_CATEGORY)
      ? [{ type: "COVERAGE", category: SYSTEM_CATEGORY, label: "core_universe_fund", reason: coreUniverseFundCoverage.anomalyReason, items: coreUniverseFundGapWithEvidence.filter((e) => e.category === SYSTEM_CATEGORY) }]
      : []),
    ...(coreUniverseFundGapWithEvidence.some((e) => e.category === "EXTERNAL_DELAY")
      ? [{ type: "COVERAGE", category: "EXTERNAL_DELAY" as const, label: "core_universe_fund", reason: coreUniverseFundCoverage.anomalyReason, items: coreUniverseFundGapWithEvidence.filter((e) => e.category === "EXTERNAL_DELAY") }]
      : []),
    ...(coreUniverseEtfGapWithEvidence.some((e) => e.category === SYSTEM_CATEGORY)
      ? [{ type: "COVERAGE", category: SYSTEM_CATEGORY, label: "core_universe_etf", reason: coreUniverseEtfCoverage.anomalyReason, items: coreUniverseEtfGapWithEvidence.filter((e) => e.category === SYSTEM_CATEGORY) }]
      : []),
    ...(coreUniverseEtfGapWithEvidence.some((e) => e.category === "EXTERNAL_DELAY")
      ? [{ type: "COVERAGE", category: "EXTERNAL_DELAY" as const, label: "core_universe_etf", reason: coreUniverseEtfCoverage.anomalyReason, items: coreUniverseEtfGapWithEvidence.filter((e) => e.category === "EXTERNAL_DELAY") }]
      : []),
    ...(moneydjParseFailures.parseFailedCount > 0
      ? [{ type: "MONEYDJ_PARSE_FAILED", category: SYSTEM_CATEGORY, jobId: "CLOUD_MONEYDJ_FUND", count: moneydjParseFailures.parseFailedCount, codes: moneydjParseFailures.parseFailedCodes }]
      : []),
    ...(moneydjParseFailures.nameOnlyCount > 0
      ? [{ type: "MONEYDJ_NAME_ONLY_NO_WEIGHT", category: SYSTEM_CATEGORY, jobId: "CLOUD_MONEYDJ_FUND", count: moneydjParseFailures.nameOnlyCount, codes: moneydjParseFailures.nameOnlyCodes }]
      : []),
    ...(currencyFormatCheck.anomaly
      ? [{ type: "FUND_CURRENCY_INVALID_FORMAT", category: SYSTEM_CATEGORY, checkedCount: currencyFormatCheck.checkedCount, invalid: currencyFormatCheck.invalid }]
      : []),
    ...(currencyOfficialCheck.anomaly
      ? [{ type: "FUND_CURRENCY_OFFICIAL_MISMATCH", category: SYSTEM_CATEGORY, mismatches: currencyOfficialCheck.mismatches }]
      : []),
    ...(newFundSkippedCurrency.length > 0
      ? [{ type: "NEW_FUND_SKIPPED_INVALID_CURRENCY", category: SYSTEM_CATEGORY, count: newFundSkippedCurrency.length, items: newFundSkippedCurrency }]
      : []),
    ...(newFundCreateFailures.length > 0
      ? [{ type: "NEW_FUND_CREATE_FAILED", category: SYSTEM_CATEGORY, count: newFundCreateFailures.length, items: newFundCreateFailures }]
      : []),
    // 2026-11-16（使用者核准，VERIFIED富蘭克林坦伯頓全球平衡基金美元A/F股Qdis→Mdis案例）：
    // newFundIsinConflicts的每一筆都已經是newFundListingDetection.ts createMissingOffshoreFunds()
    // 裡「ISIN相同、TDCC代碼(taxId)也相同」才會push進skippedIsinConflict的case（見該檔案註解）
    // ——同ISIN但代碼不同的情況根本不會進這個清單，會被當成合法新級別正常建立，不是異常。換句話
    // 說，這個清單裡的每一筆本質上都是「官方把同一檔(同ISIN+同代碼)基金的顯示名稱換了」的改名
    // 候選，不是「兩個不同身分的基金在搶同一個ISIN」這種真衝突。舊的NEW_FUND_ISIN_NAME_CONFLICT
    // 名稱把這個訊號講得像是後者，容易讓看報告的人誤以為要去查是不是資料品質問題，而不是去查證
    // 官方是否改名——改名為NEW_FUND_RENAME_CANDIDATE，讓類型名稱本身就反映真正的語意（待人工核對
    // 官方來源確認新名稱後，用review-output的UPDATE提案處理，不自動覆寫）。
    ...(newFundIsinConflicts.length > 0
      ? [{ type: "NEW_FUND_RENAME_CANDIDATE", category: SYSTEM_CATEGORY, count: newFundIsinConflicts.length, items: newFundIsinConflicts }]
      : []),
    ...(yahooFundCurrencyUnresolvedTotal > 0
      ? [{ type: "YAHOO_FUND_CURRENCY_UNRESOLVED", category: SYSTEM_CATEGORY, count: yahooFundCurrencyUnresolvedTotal, items: yahooFundCurrencyUnresolvedSamples }]
      : []),
  ];
  const systemAnomalyCount = anomalies.filter((a) => a.category === SYSTEM_CATEGORY).length;
  const externalDelayAnomalyCount = anomalies.length - systemAnomalyCount;
  // 2026-11-05（使用者核准定案前的草案）: 三級分級（BLOCKING/MINOR/EXTERNAL），取代單純的
  // SYSTEM/EXTERNAL_DELAY 兩級判斷上架標準。見 lib/daily-health-report/severity.ts 的完整規則
  // 說明與對照表。上架標準改成「連續3個交易日 BLOCKING=0」，MINOR/EXTERNAL 不擋上架。
  const severitySummary = summarizeSeverity(anomalies);
  const blockingAnomalies = anomalies.filter((a) => classifySeverity(a) === "BLOCKING");

  // 2026-11-05（使用者核准，Telegram推送第二版——合併「摘要」跟「即時推送」成一則訊息，取代第一
  // 版兩則訊息重複的設計）：BLOCKING明細裡每一項要標「已連續N天」，從最近幾次成功跑完的報告自己
  // 存的details.anomalies（production_scheduler_runs本來就會存，不用新建表）逐日重算各自的
  // BLOCKING fingerprint集合，由新到舊排序；14天已經遠超過任何合理的連續異常天數，足夠算對。
  // 2026-11-16：跟上面stockTechnicalLagConsecutiveDays共用同一份14天歷史查詢結果
  // （healthReportHistoryRows），不重複查production_scheduler_runs。
  const historicalBlockingSetsNewestFirst = healthReportHistoryRows.map((r) => {
    const hist: any[] = Array.isArray(r.details?.anomalies) ? r.details.anomalies : [];
    return new Set(hist.filter((a) => classifySeverity(a) === "BLOCKING").map((a) => anomalyFingerprint(a)));
  });
  const consecutiveDaysByFingerprint: Record<string, number> = {};
  for (const a of blockingAnomalies) {
    const fp = anomalyFingerprint(a);
    consecutiveDaysByFingerprint[fp] = countConsecutiveDays(fp, historicalBlockingSetsNewestFirst);
  }
  // 2026-11-16：STOCK_TECHNICAL_LAG第1天本來就是MINOR（見severity.ts的CONSECUTIVE_DAY_GATED_
  // TYPES），不會進到上面「BLOCKING歷史」的統計裡，用only-BLOCKING-history算出來的連續天數會
  // 少算第1天那一天。直接用一開始已經算好的stockTechnicalLagConsecutiveDays（看的是完整的原始
  // anomalies歷史，不限BLOCKING）覆蓋，顯示的「已連續N天」才會是真正的落後總天數。
  if (stockTechnicalLag.anomaly && stockTechnicalLagConsecutiveDays >= 2) {
    consecutiveDaysByFingerprint[anomalyFingerprint({ type: "STOCK_TECHNICAL_LAG" })] = stockTechnicalLagConsecutiveDays;
  }

  // Round-4, user-approved: send a short summary EVERY day, not only when something is wrong --
  // "沒收到訊息就代表出事了" means silence itself must never be the normal case. 2026-11-05第二版：
  // 只送一則訊息，BLOCKING明細附「已連續N天」標示；MINOR/EXTERNAL只顯示數量（見
  // buildDailySummary.ts）。
  // 2026-11-05（使用者核准）：00992B（街口優息非投債ETF）還沒有第一份月報，這不是異常——2026-
  // 10-08才上櫃，查過全部官方公開管道都確認目前沒有逐筆持股資料（見同輪調查），不計入BLOCKING/
  // MINOR/EXTERNAL任何一級。11/15前完全不查；11/15起每天查一次街口官網「檔案下載」區塊是否多了
  // 「月報」連結，查到就在今天的摘要多一行提醒，之後用checkpoint記住「已經提醒過」，不會每天
  // 重複提醒同一件事。
  const JKOAM_NOTIFIED_CHECKPOINT_KEY = "daily-health-report:jkoam-00992b-monthly-report-notified";
  const extraNotices: string[] = [];
  const jkoamNotifiedBefore = await readCheckpoint(JKOAM_NOTIFIED_CHECKPOINT_KEY);
  if (jkoamNotifiedBefore?.lastSymbol !== "DONE") {
    const jkoamCheck = await check00992BMonthlyReport(today);
    if (jkoamCheck.checked && jkoamCheck.found) {
      extraNotices.push("📄 街口00992B（街口優息非投債ETF）官網「檔案下載」區塊已出現月報，可以開始查證建adapter了：https://www.jkoam.com/etf/etf-info/62?tab=1");
      await writeCheckpoint(JOB, JKOAM_NOTIFIED_CHECKPOINT_KEY, runId, { lastSymbol: "DONE", processed: 1, succeeded: 1, failed: 0 });
    }
  }

  // 2026-11-13（使用者核准定案，每日健康報告通知規則第4項）: 覆蓋率98%以上、影響範圍很小的
  // COVERAGE異常（見severity.ts的isLowImpactCoverageGap）已經不再用紅燈通知，但不代表完全不看——
  // 改成每週一彙總一次，列出過去這一週（含今天）出現過的所有這類小缺口，不用新增排程，直接併在
  // 這支既有的每日cron裡、只在週一這天多組一段訊息。
  const todayDow = new Date(`${today}T00:00:00Z`).getUTCDay(); // 0=Sun ... 1=Mon
  if (todayDow === 1) {
    const sevenDaysAgo = new Date(Date.now() - 7 * 86_400_000).toISOString();
    const pastWeekRuns = await query(
      `SELECT details->'coverage' AS coverage FROM production_scheduler_runs
       WHERE job_id = $1 AND started_at >= $2::timestamptz ORDER BY started_at ASC`,
      [JOB, sevenDaysAgo],
    );
    const lowImpactByLabel = new Map<string, { label: string; minPct: number; maxPct: number; days: number }>();
    const todaysLowImpact = coverage.filter((c) => c.anomaly && isLowImpactCoverageGap({ type: "COVERAGE", reason: c.anomalyReason }));
    const allRuns = [...pastWeekRuns.map((r) => r.coverage as Array<{ label: string; coveragePct: number | null; anomaly: boolean }> | null), todaysLowImpact];
    for (const dayCoverage of allRuns) {
      if (!dayCoverage) continue;
      for (const c of dayCoverage) {
        if (!c?.anomaly || c.coveragePct == null || c.coveragePct < 98 || c.coveragePct >= 100) continue;
        const existing = lowImpactByLabel.get(c.label);
        if (existing) { existing.minPct = Math.min(existing.minPct, c.coveragePct); existing.maxPct = Math.max(existing.maxPct, c.coveragePct); existing.days++; }
        else lowImpactByLabel.set(c.label, { label: c.label, minPct: c.coveragePct, maxPct: c.coveragePct, days: 1 });
      }
    }
    if (lowImpactByLabel.size > 0) {
      extraNotices.push("📊 本週小幅覆蓋率缺口彙總（覆蓋率98%以上，未達紅燈門檻，僅供留意）：");
      for (const { label, minPct, maxPct, days } of lowImpactByLabel.values()) {
        const pctText = minPct === maxPct ? `${minPct.toFixed(1)}%` : `${minPct.toFixed(1)}%–${maxPct.toFixed(1)}%`;
        extraNotices.push(`- ${label}：過去7天出現${days}次，覆蓋率${pctText}`);
      }
    }

    // 2026-11-16（使用者核准，第二項告警降噪）: 新加坡大華黃金及綜合基金（美元）等
    // CORE_UNIVERSE_FUND_KNOWN_EXCEPTION_IDS裡的已知例外，已經從上面core_universe_fund的每日
    // 覆蓋率分母/缺口清單排除，不再觸發每日紅燈——但不是靜默刪除，這裡每週一查一次目前狀態，
    // 只要還查無代碼就持續提醒；哪天真的解決了（例如查到真正能用的代碼、fund_history重新開始
    // 更新），這裡自然不會再出現，不需要另外維護「已解決」名單。
    const knownExceptionStatus = await checkCoreUniverseFundKnownExceptionStatus(query);
    if (knownExceptionStatus.length > 0) {
      extraNotices.push("ℹ️ 核心母體覆蓋率已知例外提醒（代碼查無，已知且已核准不計入每日紅燈，每週一提醒一次）：");
      for (const e of knownExceptionStatus) {
        extraNotices.push(`- ${e.name}：資料來源=${e.dataProvider ?? "無"}，fund_history最新日期=${e.fundHistoryMaxDate ?? "從未有過"}`);
      }
    }
  }

  if (stockTechnicalMarketFailureStreak.failingMarkets.length > 0) {
    extraNotices.push("⚠️ 以下市場的技術指標輪轉排程連續2次執行都失敗（只列出，不計入紅燈/黃燈分級，不另外推播）：");
    for (const m of stockTechnicalMarketFailureStreak.failingMarkets) {
      extraNotices.push(`- ${m.market}：連續失敗${m.consecutiveFailedRuns}次，最近一次錯誤=${m.lastError ?? "（無錯誤訊息）"}`);
    }
  }

  const summary = buildDailySummary({ today, severitySummary, blockingAnomalies, consecutiveDaysByFingerprint, extraNotices });
  const notifyResult = await notifyAnomaly(summary);

  const status = anomalies.length > 0 ? "PARTIAL" : "COMPLETED";
  await finishRun(runId, JOB, "INTERNAL_HEALTH_CHECK", startedMs, {
    status, attempted: RUN_LOG_PIPELINES.length + 7 + coverage.length, completed: RUN_LOG_PIPELINES.length + 7 + coverage.length - anomalies.length,
    inserted: 0, updated: 0, failed: anomalies.length, retryableFailures: 0, checkpointAfter: null,
    details: {
      date: today, pipeline_health: pipelineHealth, stock_freshness: stockFreshness, domestic_fund_freshness: domesticFundFreshness, fx_metrics_freshness: fxMetricsFreshness, money_market_freshness: moneyMarketFreshness, global_index_freshness: globalIndexFreshness,
      etf_data_source_gap: etfDataSourceGap, yahoo_tw_return_check: yahooTwCheck, fred_commodity_check: fredCommodityCheck, coverage,
      active_etf_official_holdings: activeEtfOfficialHoldings, active_etf_official_holdings_evidence: activeEtfGapWithEvidence, local_schedule_reporting: localScheduleReporting,
      core_universe_fund_gap_evidence: coreUniverseFundGapWithEvidence,
      core_universe_fund_never_reported_count: coreUniverseFundNeverReported.length,
      core_universe_fund_never_reported_sample: coreUniverseFundNeverReported.slice(0, 20),
      core_universe_etf_gap_evidence: coreUniverseEtfGapWithEvidence,
      etf_history_gap_evidence: etfHistoryGapWithEvidence,
      moneydj_parse_failures: moneydjParseFailures,
      fund_currency_format_check: currencyFormatCheck, fund_currency_official_check: currencyOfficialCheck, new_fund_skipped_invalid_currency: newFundSkippedCurrency,
      tw_exchange_ad_hoc_closure_note: twAdHocClosureNote,
      new_fund_create_failures: newFundCreateFailures, new_fund_isin_conflicts: newFundIsinConflicts,
      yahoo_fund_currency_unresolved_total: yahooFundCurrencyUnresolvedTotal, yahoo_fund_currency_unresolved_samples: yahooFundCurrencyUnresolvedSamples,
      anomaly_count: anomalies.length, system_anomaly_count: systemAnomalyCount, external_delay_anomaly_count: externalDelayAnomalyCount,
      severity_summary: severitySummary,
      anomalies, notify_result: notifyResult, consecutive_days_by_fingerprint: consecutiveDaysByFingerprint,
    },
  });

  return Response.json({ ok: true, job: JOB, runId, status, anomalyCount: anomalies.length, systemAnomalyCount, externalDelayAnomalyCount, severitySummary, anomalies, etfDataSourceGap, activeEtfOfficialHoldings: activeEtfGapWithEvidence, yahooTwCheck, fredCommodityCheck, coverage, currencyFormatCheck, currencyOfficialCheck, notifyResult, consecutiveDaysByFingerprint, reapedStaleRunsCount: reapedStaleRuns.length, reapedStaleRuns: reapedStaleRuns.slice(0, 50) });
}
