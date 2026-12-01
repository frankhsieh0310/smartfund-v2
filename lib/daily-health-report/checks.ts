// Pure, DB-query-injected health checks for the daily report (no Next.js/Prisma import so this stays
// unit-testable with a mock QueryFn, same convention as every other pipeline this session).
import { lastScheduledOccurrence } from "./scheduleRegistry";
import { ISO_4217_CURRENCY_CODES } from "../tdcc-currency-map";
import { KNOWN_UNRESOLVABLE_FUND_IDS } from "../known-fund-exceptions.ts";

export type QueryFn = (sql: string, params: any[]) => Promise<any[]>;

export type PipelineHealth = {
  jobId: string;
  hasRunInLast24h: boolean;
  errorCount24h: number;
  writeErrorCount24h: number;
  lastStatus: string | null;
  lastError: string | null;
  anomaly: boolean;
  anomalyReasons: string[];
  /** 2026-10-19: errors matching a job's benignErrorPattern (source genuinely has no data to
   * disclose, not a pipeline failure) -- counted here instead of errorCount24h, never contributes
   * to anomaly. */
  sourceUnavailableCount24h: number;
  /** 2026-10-31: 被reapStaleRunningRuns()收割成FAILED/STALE_RUN_REAPED的紀錄數——已自動處理，
   * 不計入anomaly，但要讓使用者看得到次數。 */
  staleReapedCount24h: number;
  /** 2026-11-02（使用者核准）: 這個job被外部來源用429/403拒絕存取（見EXTERNAL_BLOCK_ERROR_
   * PATTERNS）、而且過去24小時完全沒有COMPLETED時才非null——category要用EXTERNAL_DELAY，不是
   * SYSTEM，因為問題在對方那邊、不是我們程式出錯。只有程式本身出錯（例外、寫入失敗、逾時等，
   * error不match這個pattern）才維持SYSTEM。consecutiveDaysBlocked讓使用者看得到被擋多久，不准
   * 隱藏。 */
  externalBlock: { reason: string; lastBlockedAt: string; consecutiveDaysBlocked: number } | null;
};

// 2026-10-19（使用者撤回上午的排除，改成更嚴格的規則）: 上午曾經把 CLOUD_MONEYDJ_FUND 的
// MONEYDJ_DISCLOSED_HOLDINGS_MISSING 整類排除，當時的依據（ACCA190 一筆抽樣）不夠——事後用
// 30 小時失敗紀錄隨機抽 10 檔實際打開 MoneyDJ 頁面核對，9/10 其實都有真實持股表，是解析程式的
// bug（見 lib/cloud-ingestion/moneydjFundDisclosure.ts 同日的修正），不是「來源無資料」。
// 現在只有 MONEYDJ_HOLDINGS_NOT_DISCLOSED（頁面自己明確顯示「目前無投資明細資料」的那一種）
// 才算「來源無資料、不計入異常」；MONEYDJ_HOLDINGS_NAME_ONLY_NO_WEIGHT（有名稱沒比例，已知
// 型態但還不能寫入，待 schema 核准）與 MONEYDJ_HOLDINGS_PARSE_FAILED（其他真的解析不出來的）
// 一律算異常。
const BENIGN_ERROR_PATTERNS: Record<string, RegExp> = {
  CLOUD_MONEYDJ_FUND: /MONEYDJ_HOLDINGS_NOT_DISCLOSED/,
  // 2026-10-21: the route itself already excludes permanent SEC_NO_CANONICAL_FACTS CIKs from its own
  // `error` field (see cloud-sec-financial-incremental/route.ts), so this rarely needs to match
  // anything in practice -- kept as defense in depth in case an older run's error field (written
  // before that fix was deployed) still contains one.
  CLOUD_SEC_FINANCIAL_INCREMENTAL: /SEC_NO_CANONICAL_FACTS/,
};

// 2026-11-02（使用者核准）: CLOUD_MONEYDJ_FUND VERIFIED從429/403降到4次/天之後依然幾乎每次
// 第一檔就被擋（見route.ts自己的backoffStop：撞到429/403立即停止這次invocation，不繼續嘗試
// 加重封鎖）——這是MoneyDJ對來源IP本身的外部封鎖，不是我方程式問題，health report要能分辨。
// finishRun的error欄位格式是route.ts自己組的`${failures.length} failures; e.g. HTTP_429`，
// 所以這裡比對HTTP_429/HTTP_403。只對有登記在這裡的job生效，不是全domain套用，避免掩蓋其他
// job真正的SYSTEM問題。
const EXTERNAL_BLOCK_ERROR_PATTERNS: Record<string, { pattern: RegExp; label: string }> = {
  CLOUD_MONEYDJ_FUND: { pattern: /HTTP_429|HTTP_403/, label: "MoneyDJ拒絕存取（HTTP 429）" },
};

/** 往前掃過去 maxDays 天（UTC 日曆日），算從今天（含）開始連續幾天「這個job當天每一筆非
 * STALE_RUN_REAPED的紀錄都符合externalBlock pattern、而且當天完全沒有COMPLETED」。只要有一天
 * 不符合（有COMPLETED，或當天完全沒執行，或有不符合pattern的錯誤），streak就停在那裡，不繼續
 * 往更早算。 */
export async function computeConsecutiveBlockedDays(
  query: QueryFn, jobId: string, pattern: RegExp, maxDays = 30,
): Promise<number> {
  const rows = await query(
    `SELECT started_at::text, status, error FROM production_scheduler_runs
      WHERE job_id = $1 AND started_at > now() - interval '${maxDays} days'
      ORDER BY started_at DESC`,
    [jobId],
  );
  const byDate = new Map<string, { hasCompleted: boolean; allBlockedOrReaped: boolean; hasAny: boolean }>();
  for (const r of rows) {
    const date = String(r.started_at).slice(0, 10);
    const entry = byDate.get(date) ?? { hasCompleted: false, allBlockedOrReaped: true, hasAny: false };
    entry.hasAny = true;
    if (r.status === "COMPLETED") entry.hasCompleted = true;
    const isReaped = r.error === "STALE_RUN_REAPED";
    const isBlocked = !!r.error && pattern.test(r.error);
    if (!isReaped && !isBlocked) entry.allBlockedOrReaped = false;
    byDate.set(date, entry);
  }
  const todayUtc = new Date().toISOString().slice(0, 10);
  let streak = 0;
  for (let i = 0; i < maxDays; i++) {
    const d = new Date(Date.now() - i * 86_400_000).toISOString().slice(0, 10);
    const entry = byDate.get(d);
    if (!entry || !entry.hasAny || entry.hasCompleted || !entry.allBlockedOrReaped) {
      if (d === todayUtc && (!entry || !entry.hasAny)) continue; // 今天可能還沒輪到執行，不算斷streak
      break;
    }
    streak++;
  }
  return streak;
}

// Checks production_scheduler_runs for a given job_id over the last 24h. A pipeline with ZERO runs in
// the window is itself an anomaly (the schedule expects at least one run per day for all six jobs this
// covers) -- never silently treated as "fine because nothing to report".
//
// 2026-10-19（使用者核准，修正昨天的 B 類誤報——這不是使用者要求保留的規則，只有基準日邏輯
// 是使用者昨天要求暫時沿用）：
//
// (a) NO_RUN_IN_LAST_24H 原本是死板的「過去24小時有沒有任何一次執行」，對平日/特定時段限定
//     的排程（例如只在平日 06-08 點跑的 TW_ETF_DAY_CHANGE）會在健康報告自己 08:30 查詢的
//     時間點之前誤判成「沒跑」。改成用 lib/daily-health-report/scheduleRegistry.ts 的真實排程
//     設定算出「這支排程最近一次『應該』已經執行的時間點」，只有真的超過那個時間（留 30 分鐘
//     寬限期，涵蓋平台排程本身的執行延遲）還沒有對應的執行紀錄，才算異常。查不到排程設定的
//     工作（例如本身就是用自我循環 workflow 驅動、沒有單一 cron 表達式可用的排程）維持原本
//     「過去24小時」的保守判斷，不是這次的修正範圍。
// (b) LAST_RUN_PARTIAL 原本只看「最近一次執行」的狀態，對有 checkpoint 分段執行的排程
//     （例如每次只處理一小批、靠多次執行慢慢清完母體），健康報告剛好查到還在跑的那一批
//     就會誤判。改成看過去24小時的「所有」執行紀錄：只要其中任何一筆是 COMPLETED，或任何一筆
//     的 checkpoint 回報 wrapped=true（代表母體已經跑完整整一圈），就不算異常——真正異常的
//     情況是「過去24小時全部都是 PARTIAL/FAILED，完全沒有一次跑完整個母體」。
// 2026-10-31（使用者核准，比shadow_cycle_reset更可靠的版本）: 原本用shadow_cycle_reset=true
// 當「跑完一輪」的證明，但這個訊號本身是機率性的（約每2-3天才出現一次）——如果健康報告剛好查到
// 沒有reset的24小時窗口，一樣會誤報，不是真的根治。改成更直接的健康定義：這類滾動式shadow job
// 看「過去72小時checkpoint游標是否真的前進過」(production_scheduler_checkpoints.updated_at)
// + 「最近的執行裡沒有連續3次以上FAILED」——這兩個條件只要滿足，就代表這支job確實在正常往前
// 處理、不是卡死，不需要等到某個特定訊號出現才算健康。
const ROLLING_SHADOW_JOBS: Record<string, string> = {
  HOLDINGS_ALT_SOURCE_SYNC: "holdings-alt-source-sync:shadow-cursor",
};

export async function checkPipelineRunLog(query: QueryFn, jobId: string): Promise<PipelineHealth> {
  const rows = await query(
    `SELECT status, error, details->>'write_error_count' AS write_error_count, started_at,
            details->'checkpoint_after'->>'wrapped' AS wrapped,
            details->>'shadow_cycle_reset' AS shadow_cycle_reset
       FROM production_scheduler_runs
      WHERE job_id = $1 AND started_at > now() - interval '24 hours'
      ORDER BY started_at DESC`,
    [jobId],
  );

  const rollingShadowCheckpointKey = ROLLING_SHADOW_JOBS[jobId];
  let rollingShadowHealthy = false;
  if (rollingShadowCheckpointKey) {
    const [checkpointRows, recentRows] = await Promise.all([
      query(`SELECT updated_at FROM production_scheduler_checkpoints WHERE checkpoint_key = $1`, [rollingShadowCheckpointKey]),
      query(`SELECT status FROM production_scheduler_runs WHERE job_id = $1 ORDER BY started_at DESC LIMIT 10`, [jobId]),
    ]);
    const checkpointAdvancedRecently = checkpointRows[0]?.updated_at
      ? new Date(checkpointRows[0].updated_at).getTime() > Date.now() - 72 * 60 * 60 * 1000
      : false;
    let consecutiveFailed = 0;
    for (const r of recentRows) {
      if (r.status !== "FAILED") break;
      consecutiveFailed++;
    }
    rollingShadowHealthy = checkpointAdvancedRecently && consecutiveFailed < 3;
  }

  const benignPattern = BENIGN_ERROR_PATTERNS[jobId];
  // 2026-10-31（使用者核准，STALE_RUN_REAPED保底機制）: route.ts在算異常之前已經先呼叫
  // reapStaleRunningRuns()，把卡死的IN_PROGRESS收割成FAILED/STALE_RUN_REAPED——這種「已經被
  // 自動處理掉」的紀錄不該被這裡的ERROR_COUNT/LAST_RUN_FAILED/STUCK_IN_PROGRESS又重新算成
  // 還在發生的SYSTEM異常，但要單獨記次數讓使用者看到有收割過。這是跨所有job的全域判斷
  // （不像benignPattern是per-job），因為STALE_RUN_REAPED這個標記本身就是全域共用的。
  const isStaleReaped = (errMsg: string | null) => errMsg === "STALE_RUN_REAPED";
  const isBenignError = (errMsg: string | null) => isStaleReaped(errMsg) || (!!errMsg && !!benignPattern && benignPattern.test(errMsg));
  const staleReapedCount24h = rows.filter((r) => isStaleReaped(r.error)).length;
  // 2026-10-21（使用者核准）: VERIFIED live case -- CLOUD_ETF_PRICE's 01:17 run failed one symbol
  // (00408A, YAHOO_CHART_NULL), but the very next 02:17 run (same checkpoint, same symbol pool)
  // came back completely clean and the symbol already has today's expected data -- that was a
  // transient upstream hiccup the pipeline's own hourly retry already absorbed, not an open
  // problem. Counting every error row inside the 24h window (old behavior) kept re-flagging a
  // failure the pipeline had already healed itself. Only count errors as still-unresolved: scan
  // from the newest run backwards and stop as soon as a clean (non-error) run is hit -- a later
  // clean run is itself the evidence that whatever failed earlier that day no longer needs
  // surfacing as a system anomaly.
  const errorCount24h = (() => {
    let n = 0;
    for (const r of rows) {
      if (r.error == null || isBenignError(r.error)) break;
      n++;
    }
    return n;
  })();
  const sourceUnavailableCount24h = rows.filter((r) => isBenignError(r.error)).length;
  const writeErrorCount24h = rows.reduce((sum, r) => sum + (Number(r.write_error_count) || 0), 0);
  const last = rows[0] ?? null;

  const anomalyReasons: string[] = [];

  // (a) 排程感知的 NO_RUN 判斷
  const scheduledAt = lastScheduledOccurrence(jobId, new Date());
  let hasRunInLast24h: boolean;
  if (scheduledAt) {
    const graceMs = 30 * 60 * 1000;
    const overdueRows = await query(
      `SELECT 1 FROM production_scheduler_runs WHERE job_id = $1 AND started_at >= $2::timestamptz LIMIT 1`,
      [jobId, scheduledAt.toISOString()],
    );
    hasRunInLast24h = overdueRows.length > 0;
    if (!hasRunInLast24h && Date.now() - scheduledAt.getTime() > graceMs) anomalyReasons.push("NO_RUN_IN_LAST_24H");
  } else {
    hasRunInLast24h = rows.length > 0;
    if (!hasRunInLast24h) anomalyReasons.push("NO_RUN_IN_LAST_24H");
  }

  if (errorCount24h > 0) anomalyReasons.push(`ERROR_COUNT_${errorCount24h}`);
  if (writeErrorCount24h > 0) anomalyReasons.push(`WRITE_ERROR_COUNT_${writeErrorCount24h}`);

  // 2026-10-31（使用者核准，STALE_RUN_REAPED保底機制）: 已經被reapStaleRunningRuns()收割成
  // FAILED/STALE_RUN_REAPED的紀錄，不該在這裡被當成「真的FAILED」去判斷LAST_RUN_FAILED／
  // PARTIAL／STUCK_IN_PROGRESS——改用rows裡第一筆「不是被收割的」當這幾個判斷用的「最新一筆」。
  const lastReal = rows.find((r) => !isStaleReaped(r.error)) ?? null;
  const realRows = rows.filter((r) => !isStaleReaped(r.error));

  // (b) 當天是否已完整跑過一輪（COMPLETED 或 checkpoint wrapped=true 皆算），只有兩者都沒有
  //     才算真正的 PARTIAL 異常。
  // 2026-10-31（使用者核准，VERIFIED HOLDINGS_ALT_SOURCE_SYNC誤報）: 這支job是shadow/rolling
  // cycle，從不回報status=COMPLETED、checkpoint_after.wrapped也永遠是null(VERIFIED 7天168次
  // 執行全部如此)——用shadow_cycle_reset=true代表「這一輪完整跑完一圈」，跟其他job的wrapped=true
  // 是同一個語意，缺這個判斷會讓這類job不管健康與否永遠被判定成LAST_RUN_PARTIAL異常。
  const hadFullPassToday = rollingShadowHealthy || realRows.some((r) => r.status === "COMPLETED" || r.wrapped === "true" || r.shadow_cycle_reset === "true");
  const allFailedOrPartial = realRows.length > 0 && realRows.every((r) => r.status === "PARTIAL" || r.status === "FAILED");
  if (!hadFullPassToday && allFailedOrPartial) {
    if (lastReal?.status === "PARTIAL") anomalyReasons.push("LAST_RUN_PARTIAL");
    if (lastReal?.status === "FAILED") anomalyReasons.push("LAST_RUN_FAILED");
  } else if (lastReal?.status === "FAILED" && !hadFullPassToday) {
    anomalyReasons.push("LAST_RUN_FAILED");
  }

  // 2026-11-02（使用者核准）: 只有在上面確實因為「過去24小時沒有COMPLETED」才判anomaly的情況下，
  // 才進一步查是不是外部429/403封鎖——不管「程式本身出錯」（例外、寫入失敗、逾時，error不match
  // pattern）跟「對方拒絕存取」混在一起判。只有這24小時裡「所有」非STALE_RUN_REAPED的紀錄都符合
  // 封鎖pattern，才算外部因素；只要有一筆是其他原因，維持SYSTEM，不准用429掩蓋真正的程式問題。
  //
  // 2026-11-05 VERIFIED（使用者核准修正）: CLOUD_MONEYDJ_FUND在11/1、11/2（功能上線前，見下方
  // 部署時間註記）跟11/5被判成SYSTEM，11/3、11/4判成EXTERNAL_DELAY——11/5那天查到真正原因：
  // 24h窗口裡混進一筆MONEYDJ_HOLDINGS_NOT_DISCLOSED（來源自己說「無投資明細資料」，屬於
  // BENIGN_ERROR_PATTERNS、不是我方程式問題，也不是429封鎖，是第三種「無異常」狀態）跟兩筆
  // HTTP_429，原本的.every()要求「每一筆都match 429/403 pattern」，這筆benign-not-disclosed
  // 不match，導致整天被降回SYSTEM，等同用一筆「來源本來就沒資料」的正常情況去掩蓋真正的429
  // 封鎖事實。修正：benign錯誤（跟STALE_RUN_REAPED同一個待遇）不該讓.every()失敗；但同時要求
  // 至少有一筆「真的」429/403，否則單純benign、沒有任何429時不該誤標成EXTERNAL_DELAY。
  // 11/1、11/2兩天category是SYSTEM則是另一個原因（部署時間）：這個EXTERNAL_BLOCK_ERROR_PATTERNS
  // 功能本身是11/2當天核准新增的，11/2 00:30的報告執行時這段程式還沒上線，11/1更早，兩天的
  // `details`都是當時舊程式碼跑出來的快照，不是現在這套邏輯算出來的結果，不算這次要修的bug。
  let externalBlock: PipelineHealth["externalBlock"] = null;
  const blockConfig = EXTERNAL_BLOCK_ERROR_PATTERNS[jobId];
  if (
    blockConfig && !hadFullPassToday && realRows.length > 0 &&
    realRows.some((r) => !!r.error && blockConfig.pattern.test(r.error)) &&
    realRows.every((r) => isBenignError(r.error) || (!!r.error && blockConfig.pattern.test(r.error)))
  ) {
    const lastBlockedRow = realRows.find((r) => !!r.error && blockConfig.pattern.test(r.error))!; // rows已經是started_at DESC排序
    const consecutiveDaysBlocked = await computeConsecutiveBlockedDays(query, jobId, blockConfig.pattern);
    externalBlock = { reason: blockConfig.label, lastBlockedAt: lastBlockedRow.started_at, consecutiveDaysBlocked };
  }

  // 2026-10-21（使用者核准，查IN_PROGRESS根因）: VERIFIED CLOUD_NEW_FUND_LISTING_DETECTION在
  // 10/16、10/17、10/19連續卡在IN_PROGRESS，這個函式完全沒抓到——上面兩個分支只檢查
  // PARTIAL/FAILED，IN_PROGRESS兩者都不是，永遠卡住的執行紀錄就這樣對健康報告隱形。這裡補上：
  // 最新一筆是IN_PROGRESS、而且開始時間已經超過30分鐘（這些cron route的maxDuration都在120秒
  // 等級，正常執行不可能跑這麼久，30分鐘是留寬裕的保守門檻，避免把「還在跑」誤判成「卡住」）。
  // 2026-10-31：用lastReal不是last——真正還卡著的IN_PROGRESS（還沒被收割，例如剛好卡不到15分鐘）
  // 才算，已經被收割的不算。
  if (lastReal?.status === "IN_PROGRESS") {
    const startedAtMs = lastReal.started_at ? new Date(lastReal.started_at).getTime() : null;
    if (startedAtMs !== null && Date.now() - startedAtMs > 30 * 60 * 1000) {
      anomalyReasons.push("STUCK_IN_PROGRESS");
    }
  }

  const consecutiveSkipped = (() => {
    let n = 0;
    for (const r of rows) {
      if (r.status !== "SKIPPED") break;
      n++;
    }
    return n;
  })();
  if (consecutiveSkipped >= 3) anomalyReasons.push(`CONSECUTIVE_SKIPPED_${consecutiveSkipped}`);

  return {
    jobId,
    hasRunInLast24h,
    errorCount24h,
    sourceUnavailableCount24h,
    writeErrorCount24h,
    staleReapedCount24h,
    lastStatus: last?.status ?? null,
    lastError: last?.error ?? null,
    anomaly: anomalyReasons.length > 0,
    anomalyReasons,
    externalBlock,
  };
}

export type MoneydjParseFailureResult = {
  notDisclosedCount: number; // genuinely no data (MONEYDJ_HOLDINGS_NOT_DISCLOSED) -- benign
  nameOnlyCount: number; // known shape, no weight yet, pending schema approval -- not benign
  parseFailedCount: number; // anything else -- a real parser bug, not benign
  /** Distinct fund codes behind nameOnlyCount/parseFailedCount, from the 24h window's sampled
   * failures (production_scheduler_runs.details.sample_failures caps at 5 per run, so this is a
   * representative sample, not necessarily every affected fund -- still real codes, never guessed). */
  nameOnlyCodes: string[];
  parseFailedCodes: string[];
};

// 2026-10-19（使用者核准）: checkPipelineRunLog's errorCount24h/sourceUnavailableCount24h only ever
// look at ONE summary string per run (production_scheduler_runs.error, built as "{N} failures; e.g.
// {first failure's reason}") -- accurate enough for most jobs, but CLOUD_MONEYDJ_FUND's user-facing
// requirement is per-FUND: list the actual codes behind any real parse failure, not just classify
// the whole run by whichever failure happened to be sampled first. This reads the richer
// details.sample_failures array (up to 5 {code,reason} pairs per run) and classifies each one
// individually against the three error classes moneydjFundDisclosure.ts now throws.
export async function checkMoneydjParseFailures(query: QueryFn, windowHours = 24): Promise<MoneydjParseFailureResult> {
  // 2026-10-21 夜間（使用者核准）: 原本不管24小時窗口內哪次run取樣到就算——VERIFIED live:
  // HSZ19那次失敗是MONEYDJ_DISCLOSURE_SINGLE_WRITER_LOCKED（兩個排程執行重疊時的暫時性鎖衝突，
  // 設計上就是讓輸的那邊下一輪重試），之後的run已經成功，卻因為24小時窗口內「曾經」取樣到就被
  // 永久算進異常，跟checkPipelineRunLog的errorCount24h自我痊癒邏輯（「掃到最新一筆乾淨的run就
  // 停」）不一致。這裡改成同一套規則：只看「最新一次」這個code出現在sample_failures裡的那次run
  // 之後，有沒有更新的run（不管那次run的sample_failures裡有沒有取樣到這個code都一樣）——如果
  // 有，代表當時失敗後排程繼續正常跑，視為已經有機會自我痊癒，不再算進今天的異常清單；只有「這
  // 個code最後一次出現時，剛好也是這24小時窗口裡最後一次run」才算真的還沒解決。
  const rows = await query(
    `SELECT started_at::text AS started_at, details->'sample_failures' AS sample_failures
       FROM production_scheduler_runs
      WHERE job_id = 'CLOUD_MONEYDJ_FUND' AND started_at > now() - interval '${windowHours} hours'
      ORDER BY started_at ASC`,
    [],
  );
  const latestRunStartedAt = rows.length > 0 ? rows[rows.length - 1].started_at : null;
  let notDisclosedCount = 0;
  const nameOnlyCodes = new Set<string>();
  const parseFailedCodes = new Set<string>();
  const lastSeenAt = new Map<string, { startedAt: string; reason: string }>(); // code -> most recent occurrence
  for (const row of rows) {
    const sampleFailures: Array<{ code: string; reason: string }> = row.sample_failures ?? [];
    for (const f of sampleFailures) {
      if (/MONEYDJ_HOLDINGS_NOT_DISCLOSED/.test(f.reason)) { notDisclosedCount++; continue; } // benign, never self-heal-gated
      // 2026-10-30（使用者核准，VERIFIED live: ACFH03 00:15 UTC那次的"parse failed"其實是
      // reason:"HTTP_429"——這支route本來就照CLAUDE.md規則遇429就backoff_stop不硬闖，是正確
      // 行為，不是解析壞掉，卻被這裡的catch-all else歸類成MONEYDJ_PARSE_FAILED，誤導成「程式
      // 壞了要修」。HTTP 429/403/5xx是上游限流或暫時性錯誤，跟真正解析不出來的HTML是不同問題，
      // 同樣視為benign、不計入parseFailedCodes。
      if (/^HTTP_(429|403|5\d\d)$/.test(f.reason)) continue;
      lastSeenAt.set(f.code, { startedAt: row.started_at, reason: f.reason });
    }
  }
  for (const [code, last] of lastSeenAt) {
    // 自我痊癒判定：這個code最後出現的那次run，如果不是整個窗口裡最新的一次run，代表後面至少
    // 還有一次run跑過（不管那次有沒有再失敗），給它機會自己恢復，不算今天的異常。
    if (last.startedAt !== latestRunStartedAt) continue;
    if (/MONEYDJ_HOLDINGS_NAME_ONLY_NO_WEIGHT/.test(last.reason)) nameOnlyCodes.add(code);
    else parseFailedCodes.add(code);
  }
  return {
    notDisclosedCount,
    nameOnlyCount: nameOnlyCodes.size,
    parseFailedCount: parseFailedCodes.size,
    nameOnlyCodes: [...nameOnlyCodes].slice(0, 30),
    parseFailedCodes: [...parseFailedCodes].slice(0, 30),
  };
}

export type DataSourceGapResult = {
  nullCount: number;
  codes: string[]; // up to 10, for display
  knownCodes: string[]; // already-documented gaps (e.g. a suspected-delisted symbol) -- never re-raised as a fresh anomaly
  recentlyListedCodes: string[]; // 2026-11-13: newly listed, still inside the grace period -- shown for visibility, never raised as an anomaly
  newCodes: string[]; // anything NOT already documented or newly-listed -- these alone drive `anomaly`
  anomaly: boolean;
};

// 2026-10-13: 33 TPEx ETFs were found with etfs.data_source = NULL (silently excluded from
// market-close-sync's core universe -- see lib/market-close-sync/coreUniverse.ts). 32 were backfilled;
// 00838B could not be (Yahoo has no data for 00838B.TWO at all, "No data found, symbol may be
// delisted"). Listed here so it surfaces every day as a known, already-investigated data point
// ("known/suspected delisted") rather than a fresh warning that looks identical to a brand-new gap.
export const KNOWN_DATA_SOURCE_GAPS: ReadonlySet<string> = new Set(["00838B"]);

// 2026-11-13（使用者核准定案，每日健康報告第1項）: 新上市、還沒有第一筆真實成交價的商品
// （例如00413A主動玉山關鍵科技，inception_date後data_source暫時是NULL，等第一次市場收盤同步
// 寫入真正的Yahoo代號才會補上）不是異常——這是上市流程本身必經的空窗期，不需要人工處理，等排程
// 抓到第一筆成交價就會自動補上data_source（跟VERIFIED 00418A/009831/009832同一批最近上市ETF的
// 歷史：全部都是上市後幾個交易日內data_source才補上，不是卡住）。只有「上市超過10個交易日、
// 還是完全沒有data_source」才是真正的異常，才該往上回報。這裡沒有查交易日曆（CLAUDE.md既定
// 原則，不用猜交易日），用「平日（排除週六日）天數」當交易日數的近似值，跟這個檔案其他地方
// （lastCompletedUsTradingWeekday等）同樣的既有近似慣例一致。
const LISTING_GRACE_PERIOD_WEEKDAYS = 10;
function weekdaysSince(fromIso: string, now: Date): number {
  const from = new Date(`${fromIso}T00:00:00Z`);
  let count = 0;
  const cursor = new Date(from);
  while (cursor.getTime() < now.getTime()) {
    cursor.setUTCDate(cursor.getUTCDate() + 1);
    const day = cursor.getUTCDay();
    if (day !== 0 && day !== 6) count++;
  }
  return count;
}

// is_active TWSE/TPEx ETFs missing a data_source entirely fall out of market-close-sync's core
// universe without ANY error, log line, or alert (confirmed live 2026-10-13 -- this is exactly how 33
// funds went unnoticed for days). This check exists so a NEW gap (as opposed to the one already
// known and backfilled, or a brand-new listing still inside its grace period) is never silent again.
export async function checkEtfDataSourceGap(query: QueryFn, now: Date = new Date()): Promise<DataSourceGapResult> {
  const rows = await query(
    `SELECT code, inception_date::text AS inception_date FROM etfs WHERE is_active = true AND exchange IN ('TWSE','TPEx') AND data_source IS NULL ORDER BY code`,
    [],
  );
  const allCodes: string[] = rows.map((r: { code: string }) => r.code);
  const knownCodes = allCodes.filter((c) => KNOWN_DATA_SOURCE_GAPS.has(c));
  const recentlyListedCodes = rows
    .filter((r: { code: string; inception_date: string | null }) => !KNOWN_DATA_SOURCE_GAPS.has(r.code) && r.inception_date != null && weekdaysSince(r.inception_date, now) <= LISTING_GRACE_PERIOD_WEEKDAYS)
    .map((r: { code: string }) => r.code);
  const excluded = new Set([...knownCodes, ...recentlyListedCodes]);
  const newCodes = allCodes.filter((c) => !excluded.has(c));
  return { nullCount: allCodes.length, codes: allCodes.slice(0, 10), knownCodes, recentlyListedCodes, newCodes, anomaly: newCodes.length > 0 };
}

export type DataFreshnessResult = {
  label: string;
  latestDate: string | null;
  staleDays: number | null;
  anomaly: boolean;
  anomalyReason: string | null;
};

// Generic "is this table's latest date reasonably recent" check. maxStaleDays accounts for
// weekends/holidays loosely (not a full trading-calendar lookup) -- documented limitation, not a bug.
export function evaluateFreshness(label: string, latestDateIso: string | null, maxStaleDays: number): DataFreshnessResult {
  if (!latestDateIso) {
    return { label, latestDate: null, staleDays: null, anomaly: true, anomalyReason: "NO_DATA" };
  }
  const latest = new Date(latestDateIso);
  const staleDays = Math.floor((Date.now() - latest.getTime()) / 86400000);
  const anomaly = staleDays > maxStaleDays;
  return { label, latestDate: latestDateIso, staleDays, anomaly: anomaly ? true : false, anomalyReason: anomaly ? `STALE_${staleDays}D` : null };
}

export type CoverageResult = {
  label: string;
  universeCount: number;
  latestDate: string | null;
  coveredCount: number;
  coveragePct: number | null;
  missingSample: string[];
  anomaly: boolean;
  anomalyReason: string | null;
  // 2026-10-18 (使用者規則定案): 基準日的決定方式必須在「輸出」本身講清楚，不能只寫在程式碼
  // 註解裡——否則看報告的人會誤以為這是真正的交易日曆。固定兩種值：
  //   "RECENT_10D_BEST_COVERAGE"：近 10 天內覆蓋筆數最多的那一天，不是交易日曆。
  //   "LATERAL_FRESHNESS_WINDOW"：不挑單一基準日，改成「universe 裡有多少比例在最近 N 天內
  //     有資料」（etf_history/fund_history 的 LATERAL 新鮮度檢查用這種）。
  baselineMethod: "RECENT_10D_BEST_COVERAGE" | "LATERAL_FRESHNESS_WINDOW" | "TRADING_CALENDAR_WEEKDAY";
};

// 2026-10-18 (使用者規則定案，第 2b 項): 排程狀態（COMPLETED/PARTIAL）只代表「這次執行有沒有
// 出錯」，不代表「母體裡的資料真的每天都更新到」。這組函式改成直接量「最近一個排程自己有寫入
// 資料的日期，母體裡有多少比例真的有那天的資料」。
//
// 已知限制（誠實記錄，不是沒想到）：
// 1. 不是完整的交易日曆查詢（跟既有 evaluateFreshness 的限制一樣），用「表裡最近出現的日期」
//    當作「預期更新到的日期」，不是真的去查該市場是否休市。
// 2. 沒有排除「當地休市」「來源本身沒有報價（停市但仍標 active）」這兩類本次稽核已經確認過的
//    合理缺口，所以覆蓋率沒到 100% 不等於一定是真問題，需要人工對照當天已知的合理缺口清單。
// 2b. 拿最近 10 天「覆蓋筆數最多」的那一天當基準日，不是單純拿「表裡最新出現的日期」——
//    VERIFIED 這次用真實資料試跑時發現，週末（非交易日）偶爾還是會有少量零星寫入，若直接拿
//    「最新日期」當基準，會把一個只有 2~4% 覆蓋率的非交易日誤判成「幾乎全部排程都壞了」。拿
//    覆蓋筆數最多的那天當基準，至少能避開這個最明顯的假警報來源，但仍不是真正的交易日曆。
// 3. etf_history（1,836 萬筆）／fund_history（8,487 萬筆）這兩張表故意沒有在這裡做覆蓋率查詢
//    ——VERIFIED 這兩張表的索引都是 (id欄, date) 複合索引，date 當 WHERE 條件用不到索引，
//    之前拿 85M 筆的 fund_history 試過兩次，在這支路由僅有的 60 秒 maxDuration 預算內做這種
//    查詢風險太高（可能把健康報告本身拖垮），沒有不經同意就加新索引（DDL），所以這兩張表目前
//    仍只靠上面的排程狀態監控，覆蓋率查核留作已知待辦。
async function evaluateCoverage(
  query: QueryFn,
  label: string,
  table: string,
  dateCol: string,
  idCol: string,
  universeCountSql: string,
  suppressAnomaly = false,
): Promise<CoverageResult> {
  const universeRows = await query(universeCountSql, []);
  const universeCount = Number(universeRows[0]?.n ?? 0);
  if (universeCount === 0) {
    return { label, universeCount: 0, latestDate: null, coveredCount: 0, coveragePct: null, missingSample: [], anomaly: false, anomalyReason: null, baselineMethod: "RECENT_10D_BEST_COVERAGE" };
  }
  // 基準日 = 最近 10 天內「覆蓋筆數最多」的那一天，不是單純「最新出現的日期」，見上方 2b 註解。
  const bestDayRows = await query(
    `SELECT ${dateCol}::text AS d, COUNT(DISTINCT ${idCol})::int AS n FROM ${table}
     WHERE ${dateCol} > now() - interval '10 days' GROUP BY ${dateCol} ORDER BY n DESC, d DESC LIMIT 1`,
    [],
  );
  const latestDate = bestDayRows[0]?.d ?? null;
  const coveredCount = Number(bestDayRows[0]?.n ?? 0);
  if (!latestDate) {
    return { label, universeCount, latestDate: null, coveredCount: 0, coveragePct: 0, missingSample: [], anomaly: !suppressAnomaly, anomalyReason: "NO_RECENT_DATA", baselineMethod: "RECENT_10D_BEST_COVERAGE" };
  }
  const coveragePct = (coveredCount / universeCount) * 100;
  const anomaly = !suppressAnomaly && coveragePct < 100;
  return {
    label, universeCount, latestDate, coveredCount, coveragePct, missingSample: [],
    anomaly, anomalyReason: anomaly ? `COVERAGE_${coveragePct.toFixed(1)}PCT` : null,
    baselineMethod: "RECENT_10D_BEST_COVERAGE",
  };
}

// futures_technical_analytics -- small table (safe to scan), real universe is CORE_COMMODITY_ROOTS
// (27 roots, lib/cron/commodityUpdate.ts), NOT futures_product_roots (891 rows -- that's every
// contract-month row ever stored, not this job's actual per-commodity universe; using it as the
// denominator was a mistake caught during this round's audit).
// 2026-10-19（使用者核准，修正「全體最佳日」基準）: 這 27 個核心商品全部是美股市場商品
// （CBOT／COMEX-NYMEX／ICE／Livestock，vercel.json 排程皆平日週一到週五 19:00-21:30 UTC
// 觸發），基準日改成「最近一個已經完整結束的平日」，不是「近10天覆蓋筆數最多的那天」——
// 後者會不小心選到覆蓋率剛好較高、但不是最新交易日的某一天，掩蓋掉真正的缺口。健康報告固定
// 在 UTC 00:30 查詢，這個時間點永遠晚於前一個平日全部排程的觸發時間，所以「最近一個平日」
// 一定已經跑完，可以直接當基準，不用再找「最佳日」。
// 已知限制（誠實記錄）：只排除週六週日，沒有查真正的美股假日行事曆，遇到美股假日當天仍會被
// 誤判成「應該有資料」，跟既有 evaluateFreshness 的限制相同，不是本次新增的缺口。
function lastCompletedUsTradingWeekday(now: Date): string {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  d.setUTCDate(d.getUTCDate() - 1); // start from "yesterday" -- today's own syncs haven't fired yet
  while (d.getUTCDay() === 0 || d.getUTCDay() === 6) d.setUTCDate(d.getUTCDate() - 1); // skip Sat/Sun
  return d.toISOString().slice(0, 10);
}

export async function checkCommodityTechnicalCoverage(query: QueryFn, coreRootIds: string[], now: Date = new Date()): Promise<CoverageResult> {
  if (coreRootIds.length === 0) return { label: "commodity_technical", universeCount: 0, latestDate: null, coveredCount: 0, coveragePct: null, missingSample: [], anomaly: false, anomalyReason: null, baselineMethod: "TRADING_CALENDAR_WEEKDAY" };
  const targetDate = lastCompletedUsTradingWeekday(now);
  const dayRows = await query(
    `SELECT COUNT(DISTINCT root_id)::int AS n FROM futures_technical_analytics
     WHERE root_id = ANY($1::uuid[]) AND observed_at::date = $2::date`,
    [coreRootIds, targetDate],
  );
  const coveredCount = Number(dayRows[0]?.n ?? 0);
  const coveragePct = (coveredCount / coreRootIds.length) * 100;
  const anomaly = coveragePct < 100;
  return { label: "commodity_technical", universeCount: coreRootIds.length, latestDate: targetDate, coveredCount, coveragePct, missingSample: [], anomaly, anomalyReason: anomaly ? `COVERAGE_${coveragePct.toFixed(1)}PCT` : null, baselineMethod: "TRADING_CALENDAR_WEEKDAY" };
}

// fund_performances -- small table (12k rows, safe to scan). 2026-10-18 correction: universe is
// NOT "all active funds" -- VERIFIED the 23,053 yahoo-provider funds have ZERO rows in this table
// ever (their returns live in fund_history's own return_1m/return_3m/... columns instead, a
// completely different write path -- see checkFundHistoryFreshness below). Narrowed to the same
// "domestic, not yahoo/SEC" filter the existing domestic_fund_nav freshness check below already
// uses -- an earlier attempt that explicitly listed `data_provider IN ('SITCA','MoneyDJ',
// 'tdcc-offshore')` undercounted: VERIFIED 1,292 of the covered funds on a real sample day had
// data_provider = NULL (not one of those 3 labels) yet still had real fund_performances rows,
// which made coveragePct come out over 100%. COALESCE+NOT IN matches those NULL-provider funds too.
// 2026-10-18（第 3c 項）: 非核心（全部「非yahoo/SEC」基金，不限台灣買得到），改成只列數字
// 不標異常——核心母體覆蓋率看 checkCoreUniverseFundCoverage。
export async function checkFundPerformanceCoverage(query: QueryFn): Promise<CoverageResult> {
  return evaluateCoverage(query, "fund_performances", "fund_performances", "date", "fund_id",
    `SELECT COUNT(*)::int n FROM funds WHERE is_active = true AND COALESCE(data_provider, '') NOT IN ('yahoo', 'SEC')`, true);
}

// 2026-10-18 (使用者規則定案，第 2c 項): etf_history／fund_history 這兩張大表改用 LATERAL
// 「每檔取最新一筆」的查法，走 (id欄, date) 既有索引，不對整張表做 WHERE date = X 的全表掃描。
// 回傳「universe 裡有多少比例在最近 staleDaysThreshold 天內有資料」，不是「某個精確日期」的
// 覆蓋率（這兩張表橫跨太多市場/時區，沒有單一個「正確的那一天」）。
export async function checkHistoryFreshnessLateral(
  query: QueryFn,
  label: string,
  table: string,
  dateCol: string,
  idCol: string,
  universeTable: string,
  universeWhereSql: string,
  staleDaysThreshold: number,
  suppressAnomaly = false,
): Promise<CoverageResult> {
  // 2026-10-21（使用者核准修正）: 原本是CROSS JOIN LATERAL——一個資產如果在${table}裡完全
  // 沒有任何一列紀錄，LATERAL子查詢回傳0列，CROSS JOIN（inner）就把整個資產排除在universe
  // 分母之外，覆蓋率因此被灌水（VERIFIED：core_universe_fund因此把195檔從未抓過history的
  // 基金排除在外，universe從真實的5872被算成5677）。改成LEFT JOIN LATERAL，這類資產
  // latest.d會是NULL，正確算進universe但不算進fresh，不再被悄悄藏起來。
  const rows = await query(
    `SELECT
       COUNT(*) FILTER (WHERE latest.d >= CURRENT_DATE - $1::int)::int AS fresh,
       COUNT(*)::int AS universe
     FROM ${universeTable} u
     LEFT JOIN LATERAL (SELECT ${dateCol} AS d FROM ${table} h WHERE h.${idCol} = u.id ORDER BY h.${dateCol} DESC LIMIT 1) latest ON true
     WHERE ${universeWhereSql}`,
    [staleDaysThreshold],
  );
  const universeCount = Number(rows[0]?.universe ?? 0);
  const coveredCount = Number(rows[0]?.fresh ?? 0);
  if (universeCount === 0) return { label, universeCount: 0, latestDate: null, coveredCount: 0, coveragePct: null, missingSample: [], anomaly: false, anomalyReason: null, baselineMethod: "LATERAL_FRESHNESS_WINDOW" };
  const coveragePct = (coveredCount / universeCount) * 100;
  const anomaly = !suppressAnomaly && coveragePct < 100;
  return { label, universeCount, latestDate: null, coveredCount, coveragePct, missingSample: [], anomaly, anomalyReason: anomaly ? `COVERAGE_${coveragePct.toFixed(1)}PCT` : null, baselineMethod: "LATERAL_FRESHNESS_WINDOW" };
}

// 2026-10-18（使用者規則定案，第 3c 項）: 「核心母體」覆蓋率——只算 tw_purchasable_classification
// 裡 status='APPROVED' 的資產（台灣買得到的 4 類：境內基金／境外基金／TWSE+TPEx ETF／美股ETF），
// 目標 100%。母體目前可能是 0（TW_PURCHASABLE_CLASSIFY 寫入開關還沒打開，或還沒跑過一次），
// 這種情況回報「universe empty」而不是誤判成異常。
export async function checkCoreUniverseEtfCoverage(query: QueryFn, staleDaysThreshold: number): Promise<CoverageResult> {
  return checkHistoryFreshnessLateral(
    query, "core_universe_etf", "etf_history", "date", "etf_id",
    `(SELECT asset_id AS id FROM tw_purchasable_classification WHERE asset_type = 'ETF' AND status = 'APPROVED')`,
    "true", staleDaysThreshold,
  );
}

export type CoreUniverseEtfGapRow = { etfId: string; code: string; name: string; dataSource: string | null; exchange: string | null };

// 2026-10-21（使用者核准）: 跟 checkCoreUniverseFundGapDetail 同一個理由——這裡只回傳缺口本身，
// 證據查證（打 Yahoo Chart API 確認來源端近期到底有沒有資料）留給 route.ts 做，這個檔案保持
// 不碰網路、可單元測試的原則。
export async function checkCoreUniverseEtfGapDetail(query: QueryFn, staleDaysThreshold: number): Promise<CoreUniverseEtfGapRow[]> {
  const rows = await query(
    `SELECT c.asset_id AS "etfId", e.code, e.name, e.data_source AS "dataSource", e.exchange
       FROM tw_purchasable_classification c
       JOIN etfs e ON e.id = c.asset_id
      WHERE c.asset_type = 'ETF' AND c.status = 'APPROVED'
        AND (
          (SELECT MAX(h.date) FROM etf_history h WHERE h.etf_id = c.asset_id) IS NULL
          OR (SELECT MAX(h.date) FROM etf_history h WHERE h.etf_id = c.asset_id) < CURRENT_DATE - $1::int
        )`,
    [staleDaysThreshold],
  );
  return rows;
}
// 2026-10-19（使用者核准，「提出讓它們退出核心母體的判斷規則」）: 部分已核備、理論上「核准
// 可銷售」的境外基金，實際上因為市場本身被凍結（VERIFIED 俄羅斯相關基金的 funds.latest_nav_date
// 本身——不是我們自己同步落後，是 TDCC 原始資料本身——卡在 2022 年沒再更新過，對應俄烏戰爭後
// 俄羅斯市場交易中斷），不是排程漏抓，是來源本身沒有新資料可抓。用 funds.latest_nav_date（官方
// 發布的淨值日期本身，不是我方抓取時間）超過 180 天沒更新當判斷依據：這代表 TDCC 自己的每日
// NAV 來源都已經很久沒有這檔基金的新資料，不只是我方排程的問題，不計入核心母體覆蓋率的分母。
// 門檻刻意設得保守（180 天，遠超過任何正常市場的連假/假日），避免誤殺真正只是偶爾清淡交易、
// 排程還在正常追的基金。
const FROZEN_FUND_STALE_DAYS = 180;

// 2026-11-16（使用者核准，第二項告警降噪——已知、已接受的例外）：新加坡大華黃金及綜合基金
// （美元，ISIN SG9999001143）——VERIFIED funds.code/data_source都是null，深查過Yahoo/TDCC/
// SITCA三方都查無這檔基金可用的即時報價/對照代碼，不是我方排程或比對邏輯的bug，是真正的
// 「代碼查無」已知例外（調查過程見repo根目錄scratch_singapore_uob_gold_fix.sql）。排除在
// 「核心母體覆蓋率」的分母跟每日缺口清單之外，不再每天觸發紅燈——但不是靜默刪除：route.ts
// 的每週一彙總會再提醒一次目前狀態，真的哪天查到代碼解決了，提醒會自然消失。
// 只排除這一檔USD級別本身——SGD/其他計價級別如果出現同類問題要另外個案核准，不自動套用。
// 2026-11-29：改從 lib/known-fund-exceptions.ts 這份共用清單讀取——lib/offshore-nav-sync/
// discoverMapping.ts的每日Yahoo mapping重建也要排除同一批基金（否則手動移除的壞mapping會被
// discovery重新加回去），兩處共用同一份清單才不會各自維護、顧此失彼。
export const CORE_UNIVERSE_FUND_KNOWN_EXCEPTION_IDS: ReadonlySet<string> = KNOWN_UNRESOLVABLE_FUND_IDS;
function knownExceptionExclusionSql(column: string): string {
  const ids = [...CORE_UNIVERSE_FUND_KNOWN_EXCEPTION_IDS];
  if (ids.length === 0) return "";
  return ` AND ${column} NOT IN (${ids.map((id) => `'${id}'`).join(",")})`;
}

export async function checkCoreUniverseFundCoverage(query: QueryFn, staleDaysThreshold: number): Promise<CoverageResult> {
  // 2026-10-21（使用者核准修正）: 官方從未申報過淨值的基金（latest_nav_date IS NULL）現在改成
  // 直接排除在這個指標的universe之外——它們已經有自己獨立的分類（見下面
  // checkCoreUniverseFundNeverReported / route.ts的core_universe_fund_never_reported_count），
  // 不該在LEFT JOIN LATERAL修好之後又跑回這個「新鮮度覆蓋率」指標裡被當成異常。
  return checkHistoryFreshnessLateral(
    query, "core_universe_fund", "fund_history", "date", "fund_id",
    `(SELECT c.asset_id AS id FROM tw_purchasable_classification c
        JOIN funds f ON f.id = c.asset_id
       WHERE c.asset_type = 'FUND' AND c.status = 'APPROVED'
         AND f.latest_nav_date IS NOT NULL
         AND f.latest_nav_date >= CURRENT_DATE - ${FROZEN_FUND_STALE_DAYS}${knownExceptionExclusionSql("c.asset_id")})`,
    "true", staleDaysThreshold,
  );
}

export type CoreUniverseFundGapRow = { fundId: string; code: string | null; name: string; dataProvider: string | null; latestNavDate: string | null };

// 2026-10-21（使用者核准）: the bare % from checkCoreUniverseFundCoverage above isn't enough to tell
// SYSTEM from EXTERNAL_DELAY -- the caller (route.ts, which unlike this file is allowed to make
// outbound fetches) cross-references this list against SITCA's own published NAV CSV to classify
// each one with real evidence, same discipline as the active-ETF gap check already does.
// `latestNavDate` is included so the caller can tell "approved for sale but the source has never
// once published a NAV for this share class" (latestNavDate IS NULL) apart from "reported before,
// now stale" (latestNavDate is some old date) -- the former is its own category (see route.ts),
// not a daily-recurring EXTERNAL_DELAY anomaly.
export async function checkCoreUniverseFundGapDetail(query: QueryFn, staleDaysThreshold: number): Promise<CoreUniverseFundGapRow[]> {
  const rows = await query(
    `SELECT c.asset_id AS "fundId", f.code, f.name, f.data_provider AS "dataProvider", f.latest_nav_date::text AS "latestNavDate"
       FROM tw_purchasable_classification c
       JOIN funds f ON f.id = c.asset_id
      WHERE c.asset_type = 'FUND' AND c.status = 'APPROVED'
        AND (f.latest_nav_date IS NULL OR f.latest_nav_date >= CURRENT_DATE - ${FROZEN_FUND_STALE_DAYS})
        AND (
          (SELECT MAX(h.date) FROM fund_history h WHERE h.fund_id = c.asset_id) IS NULL
          OR (SELECT MAX(h.date) FROM fund_history h WHERE h.fund_id = c.asset_id) < CURRENT_DATE - $1::int
        )${knownExceptionExclusionSql("c.asset_id")}`,
    [staleDaysThreshold],
  );
  return rows;
}

// 2026-11-16（使用者核准）：給 route.ts 週一彙總用——已知例外目前的狀態（還查無代碼就持續出現；
// 哪天真的解決了代碼問題，這裡自然查不到，週一彙總的提醒也會自然消失，不用手動維護「已解決」
// 清單）。獨立於上面「排除已知例外」的覆蓋率/缺口查詢，不影響那兩個查詢的分母或清單。
export type CoreUniverseFundKnownExceptionStatus = { fundId: string; name: string; dataProvider: string | null; fundHistoryMaxDate: string | null };
export async function checkCoreUniverseFundKnownExceptionStatus(query: QueryFn): Promise<CoreUniverseFundKnownExceptionStatus[]> {
  const ids = [...CORE_UNIVERSE_FUND_KNOWN_EXCEPTION_IDS];
  if (ids.length === 0) return [];
  const rows = await query(
    `SELECT f.id AS "fundId", f.name, f.data_provider AS "dataProvider",
            (SELECT MAX(h.date)::text FROM fund_history h WHERE h.fund_id = f.id) AS "fundHistoryMaxDate"
       FROM funds f WHERE f.id = ANY($1::text[])`,
    [ids],
  );
  return rows;
}

// etf_history (1,836 萬筆) -- universe = 全部 active ETF，4 天內有新資料才算 fresh（跟既有
// evaluateFreshness 的 tw_stock_price/domestic_fund_nav 用同一個寬鬆門檻慣例）。
// 2026-10-18（第 3c 項）: 這是「非核心」（全部 active 資產，不限台灣買得到）的覆蓋率——改成
// suppressAnomaly=true，只列出數字供參考，不再標記異常。真正要達到 100% 目標、會觸發異常的
// 是上面的 checkCoreUniverseEtfCoverage/checkCoreUniverseFundCoverage（只算核心母體）。
export async function checkEtfHistoryFreshness(query: QueryFn): Promise<CoverageResult> {
  return checkHistoryFreshnessLateral(query, "etf_history", "etf_history", "date", "etf_id", "etfs", "u.is_active = true AND u.data_source IS NOT NULL", 4, true);
}

// fund_history (8,487 萬筆) -- 只檢查 yahoo-provider 基金（它們的報酬率只存在這張表，不是
// fund_performances，見上方說明），universe = 23,053 檔 yahoo-provider active fund。非核心，
// 同上不標異常。
export async function checkFundHistoryFreshness(query: QueryFn): Promise<CoverageResult> {
  return checkHistoryFreshnessLateral(query, "fund_history_yahoo", "fund_history", "date", "fund_id", "funds", "u.is_active = true AND u.data_source IS NOT NULL AND u.data_provider = 'yahoo'", 4, true);
}

// etf_performances -- small table (119k rows, safe to scan). Universe is intentionally the FULL
// active-ETF set here (not narrowed to TW/TWO), since this table is fed by multiple jobs
// (market-close-sync, etf-returns-sync, etf-returns-sync-tw) whose combined coverage is what
// actually matters to anyone reading return_1d -- this check is data-outcome-based, not tied to one
// job_id, same convention as the existing domestic_fund_nav freshness check below.
// 2026-10-18（第 3c 項）: 非核心（全部 active ETF，不限台灣買得到），只列數字不標異常。
export async function checkEtfPerformanceCoverage(query: QueryFn): Promise<CoverageResult> {
  return evaluateCoverage(query, "etf_performances", "etf_performances", "date", "etf_id", `SELECT COUNT(*)::int n FROM etfs WHERE is_active = true`, true);
}

export type YahooTwReturnSample = {
  code: string;
  ourReturn1y: number | null;
  yahooTwReturn1y: number | null; // null when the fetch itself failed/was rate-limited
  fetchFailed: boolean;
  /** 2026-10-21 夜間：true 代表第一次抓取失敗、重試過一次。單純紀錄用，不影響分類邏輯。 */
  retried?: boolean;
};

export type YahooTwReturnCheckResult = {
  samples: YahooTwReturnSample[];
  /** Any sample whose |diff| exceeds this, or whose fetch failed, is flagged. */
  mismatches: Array<YahooTwReturnSample & { diff: number | null }>;
  /** 2026-10-31（使用者核准）: mismatches 裡真正「兩邊數值對不上」的那一批(oneSided或diff超過
   * 門檻)——這才是真的SYSTEM異常。 */
  valueMismatches: Array<YahooTwReturnSample & { diff: number | null }>;
  /** 單純「這次抓取失敗」（429/逾時/來源暫時連不上，不是數值分歧）——偶發的抓取失敗跟「兩邊
   * 數值真的不一致」是不同性質的問題：一個是來源暫時連不上(EXTERNAL_DELAY)，一個是我們的
   * parser或資料真的跟Yahoo奇摩算出來的不一樣(SYSTEM)。009812這種單次抓取失敗、下次就正常，
   * 本質上就是前者，不該跟後者混在一起算SYSTEM異常。 */
  fetchFailures: Array<YahooTwReturnSample & { diff: number | null }>;
  anomaly: boolean;
};

// Per docs/specs/yahoo-return-discrepancy.md: our stored return_1y (Yahoo global API) and Yahoo奇摩's
// own displayed value are known to NOT always agree exactly (different basis date, NAV- vs
// price-based calculation) -- a few points of drift is expected, not an anomaly. This threshold is
// for catching a REAL regression (e.g. the parser breaking after a Yahoo奇摩 page redesign, or a
// figure suddenly off by tens of points), not for chasing exact equality with a source that this
// project's own investigation found is never going to match exactly.
const MISMATCH_THRESHOLD_PCT_POINTS = 15;

// 2026-10-21（使用者核准）: VERIFIED live -- 00990B（國泰收益非投等債，2026-06-29 才上市，不到
// 4 個月）被標成 mismatch，但實際上我方和 Yahoo奇摩兩邊的 return_1y 都是 null（都認為「還沒有
// 一年可算」，完全一致），不是對不上。舊邏輯把「兩邊都是 null」跟「fetchFailed」混在同一個
// `diff === null` 分支，等於把「雙方一致地沒有資料」誤判成異常。只有「一邊有值、另一邊沒有」
// 才是真正的分歧，才該算 mismatch；兩邊都是 null 時 diff 本來就該是 null，但不計入異常。
export function evaluateYahooTwReturnConsistency(samples: YahooTwReturnSample[]): YahooTwReturnCheckResult {
  const withDiff = samples.map((s) => ({ ...s, diff: s.ourReturn1y != null && s.yahooTwReturn1y != null ? Math.abs(s.ourReturn1y - s.yahooTwReturn1y) : null }));
  const mismatches = withDiff.filter((s) => {
    if (s.fetchFailed) return true;
    const bothNull = s.ourReturn1y == null && s.yahooTwReturn1y == null;
    if (bothNull) return false; // 雙方一致沒有資料（例如新上市未滿一年）——不是分歧
    const oneSided = (s.ourReturn1y == null) !== (s.yahooTwReturn1y == null);
    if (oneSided) return true; // 一邊有值一邊沒有——真的分歧
    return s.diff !== null && s.diff > MISMATCH_THRESHOLD_PCT_POINTS;
  });
  // 2026-10-31（使用者核准）: 單純fetchFailed（這次抓不到，不是數值分歧）歸EXTERNAL_DELAY；
  // 真正數值分歧(oneSided或diff超過門檻)才是SYSTEM。
  const fetchFailures = mismatches.filter((s) => s.fetchFailed);
  const valueMismatches = mismatches.filter((s) => !s.fetchFailed);
  return { samples, mismatches, valueMismatches, fetchFailures, anomaly: valueMismatches.length > 0 };
}

// 2026-10-25（使用者核准定案）: OFFSHORE_DIVIDEND_TDCC_WRITE開啟前抽查過2筆跟總代理官網完全
// 一致，但「每天持續抽查」不能每天真的去逐一爬5個不同總代理官網（太慢、太脆弱），改成每天
// 重新下載TDCC CSV本身（跟寫入時用的是同一個來源），比對我們已經寫入的紀錄是否還是跟CSV現在
// 的值一致——抓的是「我們寫入後，來源資料被更正/我們寫入當下就有誤」這種情況，不是每天重新
// 驗證TDCC本身對不對（TDCC是官方來源，已經做過人工抽查，不是每天都要重新驗證官方本身）。
export type TdccDividendSample = {
  fundCode: string; exDate: string;
  ourAmount: number | null; tdccAmount: number | null;
  ourCurrency: string | null; tdccCurrency: string | null;
  fetchFailed: boolean;
};
export type TdccDividendCheckResult = {
  samples: TdccDividendSample[];
  mismatches: TdccDividendSample[];
  anomaly: boolean;
};
export function evaluateTdccDividendConsistency(samples: TdccDividendSample[]): TdccDividendCheckResult {
  const mismatches = samples.filter((s) => {
    if (s.fetchFailed) return true;
    if (s.ourAmount === null || s.tdccAmount === null) return s.ourAmount !== s.tdccAmount;
    const amountMismatch = Math.abs(s.ourAmount - s.tdccAmount) > 0.0001;
    const currencyMismatch = s.ourCurrency !== s.tdccCurrency;
    return amountMismatch || currencyMismatch;
  });
  return { samples, mismatches, anomaly: mismatches.length > 0 };
}

export type FredCommoditySample = {
  label: "WTI_CRUDE" | "NATURAL_GAS";
  ourSymbol: string; // our Yahoo root's symbol, e.g. "CL=F"
  ourDate: string | null;
  ourClose: number | null;
  fredSeriesId: string;
  fredDate: string | null;
  fredValue: number | null;
  fetchFailed: boolean;
};
export type FredCommodityCheckResult = {
  samples: FredCommoditySample[];
  mismatches: Array<FredCommoditySample & { diffPct: number | null }>;
  anomaly: boolean;
};

// Weekend list item 6: daily cross-check of our Yahoo-sourced WTI/Natural Gas closes against FRED's
// own published spot series (DCOILWTICO = WTI Cushing OK spot, DHHNGSP = Henry Hub spot). These are
// NOT the same instrument as our Yahoo CL=F/NG=F (front-month CONTINUOUS FUTURES, not cash spot), so
// some everyday basis/contango spread is normal and expected -- this is not meant to chase exact
// equality. VERIFIED live 2026-10-14 sample: WTI futures vs FRED spot diverged ~7.2% (95.09 vs
// 101.91), natural gas ~0.7% (3.198 vs 3.22) -- thresholds below are set above that observed normal
// spread so this only fires on a genuinely abnormal divergence (a stale/broken feed on either side,
// or a real market dislocation worth a human look), not routine futures-vs-spot basis.
const FRED_MISMATCH_THRESHOLD_PCT = { WTI_CRUDE: 12, NATURAL_GAS: 15 } as const;

export function evaluateFredCommodityConsistency(samples: FredCommoditySample[]): FredCommodityCheckResult {
  const mismatches = samples
    .map((s) => ({
      ...s,
      diffPct: s.ourClose != null && s.fredValue != null && s.fredValue !== 0
        ? Math.abs((s.ourClose - s.fredValue) / s.fredValue) * 100
        : null,
    }))
    .filter((s) => s.fetchFailed || s.diffPct === null || s.diffPct > FRED_MISMATCH_THRESHOLD_PCT[s.label]);
  return { samples, mismatches, anomaly: mismatches.length > 0 };
}

export type FundCurrencyFormatResult = {
  checkedCount: number;
  /** funds whose currency is not a valid 3-letter uppercase ISO 4217 code (e.g. leftover Chinese
   * text like "日幣") -- a format violation is always wrong regardless of what the correct value
   * should be, so this never needs an official-data comparison to flag. */
  invalid: Array<{ code: string | null; name: string; currency: string | null; dataProvider: string | null }>;
  anomaly: boolean;
};

// 2026-10-21（使用者核准）: 原本只收斂「核心母體」（tdcc-offshore + SITCA），因為當時
// data_provider='yahoo' 的6,714筆既有中文幣別還沒核准修正、範圍擴大會天天誤報。現在那6,714+2筆
// 已經核准並執行修正（見 funds_currency_backup_yahoo_20261021 備份表），範圍正式擴大到全表
// funds，不再排除任何data_provider——格式不是三碼大寫ISO代碼，不管該填什麼值，先天就是錯的，
// 不需要比對官方資料就能判定異常，當作最後一道防呆：未來任何批次更新或任何來源的新建流程只要
// 漏了幣別對應，隔天就會被這個檢查抓到。
export async function checkCoreUniverseFundCurrencyFormat(query: QueryFn): Promise<FundCurrencyFormatResult> {
  // 2026-10-21（使用者核准，不能只檢查三個大寫字母）: 改用正式ISO 4217現行流通代碼清單比對
  // （lib/tdcc-currency-map.ts的ISO_4217_CURRENCY_CODES，跟所有寫入路徑共用同一份），不再只驗證
  // 格式——"XYZ"這種格式對但查無此幣別的字串現在會被正確判定為異常。
  const validCodes = [...ISO_4217_CURRENCY_CODES];
  const rows = await query(
    `SELECT code, name, currency, data_provider FROM funds
     WHERE currency IS NOT NULL AND NOT (currency = ANY($1::text[]))
     LIMIT 50`,
    [validCodes],
  );
  const countRow = await query(
    `SELECT count(*)::int AS n FROM funds
     WHERE currency IS NOT NULL AND NOT (currency = ANY($1::text[]))`,
    [validCodes],
  );
  const invalid = rows.map((r: any) => ({ code: r.code, name: r.name, currency: r.currency, dataProvider: r.data_provider }));
  return { checkedCount: Number(countRow[0]?.n ?? invalid.length), invalid, anomaly: invalid.length > 0 };
}

export type FundCurrencyOfficialSample = {
  code: string;
  dbCurrency: string | null;
  officialIsoCurrency: string; // already translated to ISO by the caller (TDCC_CURRENCY_MAP / SITCA's own ISO column)
  source: "TDCC" | "SITCA";
};
export type FundCurrencyOfficialResult = {
  samples: FundCurrencyOfficialSample[];
  mismatches: FundCurrencyOfficialSample[];
  anomaly: boolean;
};

// 跟上面的格式檢查互補：格式檢查抓「寫錯格式」，這個抓「格式正確但幣別本身跟官方資料不一致」
// （例如又有新基金被用錯的幣別建立）。samples 由呼叫端（health-report route）用當天的 TDCC/SITCA
// 官方資料 + lib/tdcc-currency-map.ts 建出來，這裡只做純比對，維持跟其他 evaluate* 函式一樣可測試。
export function evaluateFundCurrencyOfficialConsistency(samples: FundCurrencyOfficialSample[]): FundCurrencyOfficialResult {
  const mismatches = samples.filter((s) => s.dbCurrency !== s.officialIsoCurrency);
  return { samples, mismatches, anomaly: mismatches.length > 0 };
}

export type ActiveEtfOfficialHoldingsResult = {
  checkedCount: number;
  missingOrStale: Array<{ code: string; name: string; provider: string; lastDataDate: string | null }>;
  anomaly: boolean;
};

// 2026-10-20（使用者訂立）: 每一檔現行掛牌的主動式 ETF（官方基金簡稱帶「主動」前綴——這是台灣
// 2026 年新開放的主動式 ETF 類別的官方、結構性標記，跟 lib/fundamentals brand-matching 用同一個
// 前綴判斷），都必須有最近一個交易日的官方持股快照（etf_official_daily_snapshots）。起因：
// etf-official-holdings 每個發行商的 FUND_ID_MAP 是寫死的靜態清單（見各 adapters/*.ts），新上市
// 偵測（lib/cron/newListingDetection.ts）只會在 etfs 表建立新商品，不會自動把新代號加進對應發行
// 商的 FUND_ID_MAP——這個檢查是目前唯一會主動發現「新主動式 ETF 建檔了，但官方持股抓取清單忘了
// 加」這種落差的機制，沒有就列為異常，附上代號跟投信名稱，不只是一個數字。
// staleDaysThreshold 用 4 天（跟既有 evaluateFreshness 的寬鬆門檻慣例一致），涵蓋連假。
export type LocalScheduleReportingResult = {
  missing: Array<{ label: string; jobIdPrefix: string; lastSuccessAt: string | null }>;
  anomaly: boolean;
};

// 2026-10-20（使用者訂立）: 這份健康報告自己也要把「本機排程今天沒有回報成功」列為系統問題（不
// 只靠獨立的 local-schedule-monitor 排程，兩邊都要查，互為備援）。目前已經回報的本機排程：
// 兆豐 ETF 官方持股桌機路徑（既有的 etf-official-holdings-mega-desktop-ingest 端點），加上
// tw-industry-radar 的 1330/1500/1700（透過新的 local-schedule-report 端點，run-scheduled-
// update.mjs 已改好）。OpenClaw Gateway、tw-etf-lookup-api 的摩根持股匯入/Mega uploader
// 是不同專案，端點本身已經準備好接受它們（見 local-schedule-report/route.ts 的 ALLOWED_JOB_IDS），
// 但那幾支腳本還沒改成會呼叫這個端點，所以刻意沒有放進這裡的 watched 清單——放進去會立刻造成
// 「從沒回報過」的假異常，等那幾支腳本真的接上了才加進來。
export async function checkLocalScheduleReporting(query: QueryFn): Promise<LocalScheduleReportingResult> {
  const watched = [
    { label: "SmartMatch Mega ETF Holdings（兆豐 ETF 官方持股桌機排程）", jobIdPrefix: "ETF_OFFICIAL_HOLDINGS_MEGA_DESKTOP:" },
    { label: "1330 TW Price Update（tw-industry-radar）", jobIdPrefix: "LOCAL_1330_TW_PRICE_UPDATE" },
    // 2026-10-20 查證：機構動向即時畫面讀的是雲端 institutional_daily（tw-data-updater 自己的
    // Vercel cron 寫入），不是這支本機排程——這支仍然值得監看（tw-industry-radar 自己用），只是
    // 不再是「機構動向資料來源」。
    { label: "1500 Institutional Update（tw-industry-radar）", jobIdPrefix: "LOCAL_1500_INSTITUTIONAL_UPDATE" },
    { label: "1700 TW Data Final Update（tw-industry-radar）", jobIdPrefix: "LOCAL_1700_TW_DATA_FINAL_UPDATE" },
    // 2026-10-20 新增：第一次成功回報已確認（OpenClaw 用獨立腳本測過 reportSchedule；摩根持股
    // 匯入／Mega uploader 都用 schtasks /run 實測過，log 裡的 REPORT 行確認 HTTP 200），才加進來。
    { label: "OpenClaw Gateway（tw-data-updater 本機長駐 daemon）", jobIdPrefix: "LOCAL_OPENCLAW_GATEWAY" },
    // 2026-10-28: 「tw-etf-lookup 摩根持股匯入」使用者已在2026-10-22/23自行停用這個本機排程
    // (schtasks Disable-ScheduledTask)，雲端那邊的local-schedule-monitor已經跳過它(commit
    // 9047de874)，但這支健康報告自己的watched清單是另一條獨立程式碼路徑，一直沒跳過，天天
    // 誤報成SYSTEM異常。移出清單，跟雲端那邊的處理方式一致。
    { label: "tw-etf-lookup Mega uploader", jobIdPrefix: "LOCAL_TW_ETF_LOOKUP_MEGA_UPLOADER" },
  ];
  const missing: LocalScheduleReportingResult["missing"] = [];
  for (const w of watched) {
    // 2026-11-02（VERIFIED，週末誤報修正）: 平日限定的本機排程（1330/1500/1700）先前用死板的
    // 「過去24小時有沒有成功」判斷——週一健康報告08:30執行時，上週五的最後一次執行距今已超過
    // 24小時（中間隔著整個週末沒有排程），天天誤報。改成跟checkPipelineRunLog同一套
    // scheduleRegistry排程感知判斷：有登記排程的，用「最近一次應該已經執行的時間點」(留30分鐘
    // 寬限期)比對；沒登記的（例如Mega ETF Holdings桌機排程，時間不固定、沒有VERIFIED過的cron
    // 表達式）維持原本保守的24小時判斷。
    const scheduledAt = lastScheduledOccurrence(w.jobIdPrefix, new Date());
    let isMissing: boolean;
    if (scheduledAt) {
      const graceMs = 30 * 60 * 1000;
      const overdueRows = await query(
        `SELECT 1 FROM production_scheduler_runs WHERE job_id LIKE $1 AND status IN ('COMPLETED','PARTIAL') AND started_at >= $2::timestamptz LIMIT 1`,
        [`${w.jobIdPrefix}%`, scheduledAt.toISOString()],
      );
      isMissing = overdueRows.length === 0 && Date.now() - scheduledAt.getTime() > graceMs;
    } else {
      const todayRows = await query(
        `SELECT COUNT(*)::int n FROM production_scheduler_runs WHERE job_id LIKE $1 AND status IN ('COMPLETED','PARTIAL') AND started_at >= now() - interval '24 hours'`,
        [`${w.jobIdPrefix}%`],
      );
      isMissing = todayRows[0].n === 0;
    }
    if (!isMissing) continue;
    const lastSuccessRow = await query(
      `SELECT started_at::text FROM production_scheduler_runs WHERE job_id LIKE $1 AND status IN ('COMPLETED','PARTIAL') ORDER BY started_at DESC LIMIT 1`,
      [`${w.jobIdPrefix}%`],
    );
    missing.push({ label: w.label, jobIdPrefix: w.jobIdPrefix, lastSuccessAt: lastSuccessRow[0]?.started_at ?? null });
  }
  return { missing, anomaly: missing.length > 0 };
}

export type FundHoldingsLagResult = {
  targetMonthEnd: string;
  windowOpen: boolean;
  coveragePct: number;
  laggingCount: number;
  laggingSample: Array<{ code: string | null; name: string; dbDate: string | null }>;
  anomaly: boolean;
};

// 2026-11-05（使用者核准，補上基金持股的資料結果檢查）: 不能只拿「資料還沒到上個月底
// (targetMonthEnd)」當異常——VERIFIED查證過兩件事：(1) 11/5當下全市場0檔MoneyDJ基金拿到10月底
// 資料，代表這個月的月報公布窗口根本還沒開始；(2) 過去90天的「我方第一次寫入日」分布顯示各投信
// 公布日分散在整個月、沒有單一公布日，大量集中在19/20/26/31號附近。只用「窗口有沒有打開」(只要
// 1檔到位就算打開)一樣會製造假警報——多數基金本來就會晚到月底才公布，不能窗口剛打開就說剩下的
// 都異常。改成要求「覆蓋率達到50%」才算「這個月大部分基金都已經公布、剩下的才是真的落後」，
// 50%是跟「過半數已經到位」這個保守、可驗證的事實綁在一起，不是憑感覺挑的日期。
//
// 2026-11-16（使用者核准，第三項告警降噪，VERIFIED對production資料庫實際查證）：直接查過去
// 6個月、每個月底holdings快照（asset_type='FUND', source='MONEYDJ_PUBLIC_DISCLOSURE'）在
// fund_mappings全部2,815檔MoneyDJ對照基金裡，「我方第一次寫入」的day-of-month分布：
//   - 2026-05月底資料：到了公布月15號只有1.3%到位，18號1.5%，20號1.5%——月中遠低於50%。
//   - 2026-07月底資料：15號22.4%，18號22.9%，20號24.9%——月中也遠低於50%。
//   - 2026-08月底資料：18號只有8.8%，20號跳到63.0%（單日大跳，疑似我方排程批次補跑，不是
//     官方真的在20號當天集中公布）。
//   - 2026-06月底資料：28號只有23.4%，31號跳到94.5%（同樣單日大跳）。
// 結論：這些「第一次寫入日」的跳躍主要反映我方排程批次執行的時間點，不是投信真正的公布節奏
// （呼應checks.ts/route.ts其他地方「不得用日曆猜測官方節奏，要跟官方實際進度比」的原則）——
// 所以不能把「日曆上第N天」直接當成門檻，但「月中(15號前)覆蓋率一定遠低於50%」這一點在全部
// 取樣月份裡都成立，可以當一個保守的防呆下限：即使哪天批次排程異常提前、在月初就把覆蓋率衝
// 衝高到50%以上（資料本身有問題的訊號，不是真的「大部分基金已公布」），也不會因為日曆還在
// 月初就提早開窗。因此 windowOpen 改成「覆蓋率≥50%」和「已經過了當月15號（對齊公布月份，不是
// 自然月）」兩個條件都要成立，兩者都是跟實際歷史資料對照過的保守值，不是憑感覺挑的日期。
// 2026-11-26（使用者核准，第二輪降噪：用官方期限取代日曆日近似值）：
// lib/cloud-ingestion/issuerMonthlyHoldings.ts第1行已經查證過官方依據——「依投信投顧公會規定，
// 每月第10個營業日揭露基金持有前10大標的」——是SITCA對基金月底持股揭露的法定期限，不是我方
// 猜的。原本`dayOfMonth >= 15`只是粗略近似（11月的第10個營業日通常落在13號附近，15號看起來
// 夠寬鬆），但遇到國定假日集中的月份（過年、連假），第10個營業日可能落在比15號更晚，「寫死15號」
// 這種情況下會太早觸發警報，把「還沒到法定期限」的基金也標成異常。改成實際算「當月第10個營業日」
// （排除週末+台灣國定假日），比日曆日15號更貼近官方期限。
//
// 假日清單直接沿用config/production-yahoo-daily-jobs.json裡twse-yahoo-daily/tpex-yahoo-daily
// 這個repo既有的台灣證交所公告假日來源（兩邊本來就該是同一份清單，避免維護兩份不一致的假日
// 表）；這個檔案本身保持「不碰DB/Next.js、純函式、好單元測試」的既有慣例（見檔案開頭註解），
// 所以假日清單用參數傳入，不在這裡直接import config JSON，呼叫端（route.ts）負責讀那個檔案
// 傳進來；沒有傳的話退回只排除週末（比完全不排除假日更準，但不是最準的版本）。
const TW_WEEKDAYS = [1, 2, 3, 4, 5]; // Mon-Fri，跟production-yahoo-daily-jobs.json的weekdays欄位一致

function isTwTradingDay(dateIso: string, holidays: readonly string[]): boolean {
  const weekday = new Date(`${dateIso}T00:00:00Z`).getUTCDay();
  if (!TW_WEEKDAYS.includes(weekday)) return false;
  return !holidays.includes(dateIso);
}

/** 回傳西元year/monthIndexZeroBased那個月，第n個台灣交易日的日期(YYYY-MM-DD)。 */
export function nthTwBusinessDayOfMonth(year: number, monthIndexZeroBased: number, n: number, holidays: readonly string[] = []): string {
  let count = 0;
  let day = 1;
  // 月份最多31天，上限給40天純防呆（避免holidays資料異常造成無限迴圈），不會真的用到。
  while (day <= 40) {
    const d = new Date(Date.UTC(year, monthIndexZeroBased, day));
    if (d.getUTCMonth() !== monthIndexZeroBased) break; // 已經跨到下個月，這個月份沒有第n個交易日（不應發生）
    const iso = d.toISOString().slice(0, 10);
    if (isTwTradingDay(iso, holidays)) {
      count += 1;
      if (count === n) return iso;
    }
    day += 1;
  }
  // 防呆fallback：理論上不會走到這裡（任何正常月份都有遠超過10個交易日）。
  return new Date(Date.UTC(year, monthIndexZeroBased, n)).toISOString().slice(0, 10);
}

export async function checkFundHoldingsLag(
  query: QueryFn,
  targetMonthEnd: string,
  sampleLimit = 10,
  now = new Date(),
  twHolidays: readonly string[] = [],
): Promise<FundHoldingsLagResult> {
  const totalRows = await query(`SELECT COUNT(*)::int AS n FROM fund_mappings WHERE moneydj_code IS NOT NULL`, []);
  const total = totalRows[0]?.n ?? 0;
  const reachedRows = await query(
    `SELECT COUNT(DISTINCT m.fund_id)::int AS n
       FROM fund_mappings m
       JOIN holdings h ON h.fund_id = m.fund_id AND h.asset_type = 'FUND' AND h.source = 'MONEYDJ_PUBLIC_DISCLOSURE'
      WHERE m.moneydj_code IS NOT NULL AND h.as_of_date >= $1::date`,
    [targetMonthEnd],
  );
  const reached = reachedRows[0]?.n ?? 0;
  const coveragePct = total > 0 ? (reached / total) * 100 : 0;
  // targetMonthEnd是「上個月月底」，法定揭露期限是「次月第10個營業日」，也就是targetMonthEnd
  // 那個月份的下一個月第10個交易日。
  const targetEndDate = new Date(`${targetMonthEnd}T00:00:00Z`);
  const disclosureDeadline = nthTwBusinessDayOfMonth(
    targetEndDate.getUTCFullYear(),
    targetEndDate.getUTCMonth() + 1,
    10,
    twHolidays,
  );
  const pastDeadline = now.toISOString().slice(0, 10) >= disclosureDeadline;
  // 2026-11-16核准的「覆蓋率≥50%」保守下限繼續保留——即使某天我方排程批次異常提前把覆蓋率衝高，
  // 只要還沒過法定期限，一樣不開窗；兩個條件都要成立。
  const windowOpen = coveragePct >= 50 && pastDeadline;
  if (!windowOpen) {
    return { targetMonthEnd, windowOpen: false, coveragePct, laggingCount: 0, laggingSample: [], anomaly: false };
  }
  const countRows = await query(
    `SELECT COUNT(*)::int AS n
       FROM fund_mappings m
       JOIN funds f ON f.id = m.fund_id
       LEFT JOIN LATERAL (SELECT MAX(as_of_date) AS max_asof FROM holdings WHERE fund_id = f.id AND asset_type = 'FUND' AND source = 'MONEYDJ_PUBLIC_DISCLOSURE') h ON TRUE
      WHERE m.moneydj_code IS NOT NULL AND (h.max_asof IS NULL OR h.max_asof < $1::date)`,
    [targetMonthEnd],
  );
  const laggingCount = countRows[0]?.n ?? 0;
  const sample = laggingCount > 0
    ? await query(
        `SELECT f.code, f.name,
                (SELECT MAX(as_of_date)::text FROM holdings WHERE fund_id = f.id AND asset_type = 'FUND' AND source = 'MONEYDJ_PUBLIC_DISCLOSURE') AS "dbDate"
           FROM fund_mappings m
           JOIN funds f ON f.id = m.fund_id
           LEFT JOIN LATERAL (SELECT MAX(as_of_date) AS max_asof FROM holdings WHERE fund_id = f.id AND asset_type = 'FUND' AND source = 'MONEYDJ_PUBLIC_DISCLOSURE') h ON TRUE
          WHERE m.moneydj_code IS NOT NULL AND (h.max_asof IS NULL OR h.max_asof < $1::date)
          ORDER BY f.code
          LIMIT $2`,
        [targetMonthEnd, sampleLimit],
      )
    : [];
  return {
    targetMonthEnd, windowOpen, coveragePct, laggingCount,
    laggingSample: sample.map((r: any) => ({ code: r.code, name: r.name, dbDate: r.dbDate ?? null })),
    anomaly: laggingCount > 0,
  };
}

export type StockTechnicalLagResult = {
  checkedCount: number;
  laggingCount: number;
  laggingSample: Array<{ ticker: string; priceDate: string; technicalDate: string | null }>;
  anomaly: boolean;
};

// 2026-11-05（使用者核准，補上個股技術指標的「資料結果」檢查，原本只有PIPELINE排程症狀型）:
// 直接重用lib/cron/stockTechnicalDaily.ts既有、production已經在跑的EXISTS查詢寫法（不是自己另外
// 寫一個GROUP BY全表掃描——VERIFIED對stock_history/stock_technical這兩張大表直接做MAX()
// 彙總會逾時，這個EXISTS寫法是目前唯一已知對這兩張表夠快的查法），只檢查「價格已經有新一天、
// 技術指標卻還停在舊日期」的個股，不是「從來沒算過」這種新上市情況（那不是新鮮度問題）。只掃TW
// is_active股票，跟既有stock-technical-daily cron的範圍一致。
// 2026-11-28（使用者核准，只修監控不改技術指標計算本身）: VERIFIED海外股價管線最新1-3個
// 交易日常常high/low還是null（close先到，high/low晚個幾天才補齊）——
// lib/cron/stockTechnicalDaily.ts的computeTechnicalSeries本來就會把缺high/low的那天整天
// 排除在輸出之外，不是只有那天的ATR/布林通道算不出來，所以技術指標目前「能追到」的終點本來
// 就是「high/low都齊全的最後一天」，不是「有任何股價（可能只有close）的最後一天」。原本這裡
// 拿「任何股價」當基準比，等於拿一個技術指標計算邏輯本身就到不了的終點來判斷「落後」，最新
// 1-3天缺high/low時會把整個市場幾乎所有個股都算成落後——這裡只改監控的比較基準，不改
// computeTechnicalSeries本身（那項列入上架後待辦）。
const STOCK_TECHNICAL_LAG_EXISTS_CLAUSE = `
  EXISTS (
    SELECT 1 FROM stock_history h WHERE h.stock_id = s.id
      AND h.high IS NOT NULL AND h.low IS NOT NULL
      AND h.date > COALESCE((SELECT MAX(t.date) FROM stock_technical t WHERE t.stock_id = s.id), '1900-01-01'::date)
  )`;

export async function checkStockTechnicalLag(query: QueryFn, sampleLimit = 10): Promise<StockTechnicalLagResult> {
  const countRows = await query(
    `SELECT COUNT(*)::int AS n FROM stocks s WHERE s.is_active AND s.country = 'TW' AND ${STOCK_TECHNICAL_LAG_EXISTS_CLAUSE}`,
    [],
  );
  const laggingCount = countRows[0]?.n ?? 0;
  const sample = laggingCount > 0
    ? await query(
        `SELECT s.ticker,
                (SELECT MAX(h.date)::text FROM stock_history h WHERE h.stock_id = s.id AND h.high IS NOT NULL AND h.low IS NOT NULL) AS "priceDate",
                (SELECT MAX(t.date)::text FROM stock_technical t WHERE t.stock_id = s.id) AS "technicalDate"
           FROM stocks s
          WHERE s.is_active AND s.country = 'TW' AND ${STOCK_TECHNICAL_LAG_EXISTS_CLAUSE}
          ORDER BY s.ticker
          LIMIT $1`,
        [sampleLimit],
      )
    : [];
  return {
    checkedCount: laggingCount,
    laggingCount,
    laggingSample: sample.map((r: any) => ({ ticker: r.ticker, priceDate: r.priceDate, technicalDate: r.technicalDate ?? null })),
    anomaly: laggingCount > 0,
  };
}

export type StockTechnicalSevereLagResult = {
  thresholdTradingDays: number;
  laggingCount: number;
  byCountrySample: Array<{ country: string; count: number }>;
  laggingSample: Array<{ ticker: string; country: string; priceDate: string; technicalDate: string | null; sessionsBehind: number }>;
  anomaly: boolean;
};

// 2026-11-27（使用者核准，上架前必修第3項）：跟上面checkStockTechnicalLag（只查TW、落後1天
// 就算異常，門檔很敏感，專門抓「每天該追上卻沒追上」的輕微落後）故意分開、不合併成一個檢查——
// 這裡要抓的是「整個市場從來沒被排進每日refresh，累積了很長一段時間才被發現」這種嚴重情況
// （中國A股這次就是這樣，累積了好幾個月），門檔訂得寬鬆（預設10個「交易日」，不是日曆天），
// 避免跟上面那個敏感的TW檢查互相干擾、互相稀釋彼此的語意。
//
// 用「stock_history裡，日期晚於目前stock_technical最新日期的那些row數」當「落後幾個交易日」，
// 不是用日曆天數反推——這樣天然就對齊每個市場自己實際的交易日曆（周末/假日不會被誤算成
// 落後），不用另外維護14個市場各自的假日清單，跟這個session一路遵守的「跟官方來源實際進度比，
// 不是跟日曆猜」原則一致。掃描範圍是全部active股票（不限country），讓任何市場（包含之後
// 可能新增的）都在保護範圍內，不是硬寫這次已知的15個市場清單。
export async function checkStockTechnicalSevereLag(query: QueryFn, thresholdTradingDays = 10, sampleLimit = 10): Promise<StockTechnicalSevereLagResult> {
  // 2026-11-28（使用者核准，同上STOCK_TECHNICAL_LAG_EXISTS_CLAUSE的原因）: 只算high/low都
  // 齊全的那幾天，不把「close先到、high/low還沒補齊」的最新1-3天算進落後交易日數——否則海外
  // 市場最新一天一缺high/low，幾乎全市場個股都會被算成「落後超過10個交易日」，變成每天都
  // 誤報。只改監控比較基準，不改技術指標計算本身。
  const sessionsBehindClause = `
    (SELECT COUNT(*) FROM stock_history h WHERE h.stock_id = s.id
       AND h.high IS NOT NULL AND h.low IS NOT NULL
       AND h.date > COALESCE((SELECT MAX(t.date) FROM stock_technical t WHERE t.stock_id = s.id), '1900-01-01'::date))`;
  const countRows = await query(
    `SELECT COUNT(*)::int AS n FROM stocks s WHERE s.is_active AND ${sessionsBehindClause} > $1`,
    [thresholdTradingDays],
  );
  const laggingCount = countRows[0]?.n ?? 0;
  if (laggingCount === 0) {
    return { thresholdTradingDays, laggingCount: 0, byCountrySample: [], laggingSample: [], anomaly: false };
  }
  const byCountryRows = await query(
    `SELECT s.country, COUNT(*)::int AS n FROM stocks s WHERE s.is_active AND ${sessionsBehindClause} > $1
     GROUP BY s.country ORDER BY n DESC LIMIT 20`,
    [thresholdTradingDays],
  );
  const sample = await query(
    `SELECT s.ticker, s.country,
            (SELECT MAX(h.date)::text FROM stock_history h WHERE h.stock_id = s.id AND h.high IS NOT NULL AND h.low IS NOT NULL) AS "priceDate",
            (SELECT MAX(t.date)::text FROM stock_technical t WHERE t.stock_id = s.id) AS "technicalDate",
            ${sessionsBehindClause} AS "sessionsBehind"
       FROM stocks s WHERE s.is_active AND ${sessionsBehindClause} > $1
      ORDER BY "sessionsBehind" DESC
      LIMIT $2`,
    [thresholdTradingDays, sampleLimit],
  );
  return {
    thresholdTradingDays,
    laggingCount,
    byCountrySample: byCountryRows.map((r: any) => ({ country: r.country, count: r.n })),
    laggingSample: sample.map((r: any) => ({ ticker: r.ticker, country: r.country, priceDate: r.priceDate, technicalDate: r.technicalDate ?? null, sessionsBehind: Number(r.sessionsBehind) })),
    anomaly: true,
  };
}

// 2026-11-27（使用者核准，輪轉排程連續失敗第3次才推進市場後的對應報告項）：stock-technical-
// daily-global這個輪轉排程每天每個市場最多只會留下1筆production_scheduler_runs紀錄（beginRun
// 用同一個run_key=`stock-technical-daily-global-<market>:<date>`，同一天的重試upsert同一筆，
// 最後狀態就是當天最終狀態）——所以「連續N天失敗」直接看「最近N筆依started_at排序的紀錄狀態」
// 就夠了，不用額外group by日期。這是排程症狀型檢查（只證明排程連續失敗，不是資料本身落後——
// 資料落後已經有checkStockTechnicalSevereLag獨立把關），所以回報格式故意跟其他「資料結果型」
// 檢查不同、不走anomaly/BLOCKING那套，呼叫端只列進每日報告的extraNotices，不計分級、不推播。
export type StockTechnicalMarketFailureStreakResult = {
  minConsecutiveRuns: number;
  failingMarkets: Array<{ market: string; lastError: string | null; consecutiveFailedRuns: number }>;
};

export async function checkStockTechnicalMarketFailureStreak(
  query: QueryFn,
  markets: readonly string[],
  minConsecutiveRuns = 2,
): Promise<StockTechnicalMarketFailureStreakResult> {
  const failingMarkets: StockTechnicalMarketFailureStreakResult["failingMarkets"] = [];
  for (const market of markets) {
    const rows = await query(
      `SELECT status, error FROM production_scheduler_runs
        WHERE job_id = $1 ORDER BY started_at DESC LIMIT $2`,
      [`STOCK_TECHNICAL_DAILY_GLOBAL_${market}`, minConsecutiveRuns],
    );
    if (rows.length < minConsecutiveRuns) continue; // 紀錄筆數還不夠（例如剛上線沒幾天），不算
    const allFailed = rows.every((r: any) => r.status === "FAILED");
    if (allFailed) {
      failingMarkets.push({ market, lastError: rows[0]?.error ?? null, consecutiveFailedRuns: rows.length });
    }
  }
  return { minConsecutiveRuns, failingMarkets };
}

export async function checkActiveEtfOfficialHoldingsCoverage(query: QueryFn, staleDaysThreshold = 4): Promise<ActiveEtfOfficialHoldingsResult> {
  const rows = await query(
    `SELECT e.code, e.name, e.provider,
            (SELECT MAX(s.data_date)::text FROM etf_official_daily_snapshots s WHERE s.etf_code = e.code) AS last_data_date
       FROM etfs e
      WHERE e.is_active = true AND e.name LIKE '主動%'
      ORDER BY e.code`,
    [],
  );
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - staleDaysThreshold);
  const missingOrStale = rows
    .filter((r) => !r.last_data_date || new Date(r.last_data_date) < cutoff)
    .map((r) => ({ code: r.code, name: r.name, provider: r.provider, lastDataDate: r.last_data_date ?? null }));
  return { checkedCount: rows.length, missingOrStale, anomaly: missingOrStale.length > 0 };
}

// 2026-12-01（功能與數據完整度總盤點 第7項）: checkPipelineRunLog只檢查RUN_LOG_PIPELINES這份
// 手動列出的job_id清單，不在清單裡的job不管實際成功率多低（例如france-yahoo-daily單次執行
// 9661筆裡只成功69筆、status卻照樣回報COMPLETED，因為scheduler的status欄位只代表「有跑完
// 沒當機」，不代表資料真的抓到），一律不會被health report抓到。這支函式不靠手動清單，直接掃
// production_scheduler_runs裡全部job_id，用「持續多次執行成功率都偏低」當異常條件（不是單次
// 意外），避免太敏感：
//   - 只看attempted筆數夠大的run（太小筆數的run雜訊大，例如只試1、2筆）
//   - 時間窗內至少要有minRunsInWindow次這種run才開始判斷（剛上線、資料量還很小的job不會誤報）
//   - 平均成功率低於門檻，且窗內多數（預設60%以上）的run都在門檻以下才算「持續」異常，單次
//     意外的低成功率不會觸發
export type JobSuccessRateAnomaly = {
  jobId: string;
  windowRuns: number;
  avgSuccessRatePct: number;
  worstRunSuccessRatePct: number;
  lastRunAt: string | null;
};

export async function checkAllJobsSustainedLowSuccessRate(
  query: QueryFn,
  opts: { windowDays?: number; minRunsInWindow?: number; successRateThresholdPct?: number; minAttemptedPerRun?: number } = {},
): Promise<JobSuccessRateAnomaly[]> {
  const windowDays = opts.windowDays ?? 7;
  const minRunsInWindow = opts.minRunsInWindow ?? 3;
  const successRateThresholdPct = opts.successRateThresholdPct ?? 50;
  const minAttemptedPerRun = opts.minAttemptedPerRun ?? 5;

  const rows = await query(
    `SELECT job_id, attempted, failed, started_at
       FROM production_scheduler_runs
      WHERE started_at > now() - ($1 || ' days')::interval
        AND attempted >= $2
      ORDER BY job_id, started_at DESC`,
    [windowDays, minAttemptedPerRun],
  );

  // 2026-12-01修正（第二版）: 原本用completed/attempted當成功率，但很多job的completed語意是
  // 「真的有新資料寫入」，攤銷到「掃過一輪、剛好今天沒有新資料」這種完全正常的情況（例如
  // OFFSHORE_NAV_TDCC_SYNC官方今天沒更新、CONSENSUS_LIVE_INGEST大多數候選本來就不會被分類），
  // 這些completed天生就會偏低，不是故障，用completed/attempted會把一堆健康的job也標記異常。
  // 真正可靠、跨job語意一致的異常訊號是failed（VERIFIED：france-yahoo-daily failed/attempted
  // 91.7%、CLOUD_YAHOO_FUNDAMENTALS_REFRESH failed/attempted 100%，兩個都是已知真正故障的
  // job；OFFSHORE_NAV_TDCC_SYNC、CONSENSUS_LIVE_INGEST這些健康的job failed永遠是0）。改成
  // failed/attempted（失敗率），而不是completed/attempted（完成率）。
  const byJob = new Map<string, Array<{ attempted: number; failed: number; startedAt: string }>>();
  for (const r of rows) {
    const list = byJob.get(r.job_id) ?? [];
    list.push({
      attempted: Number(r.attempted),
      failed: Number(r.failed),
      startedAt: r.started_at,
    });
    byJob.set(r.job_id, list);
  }

  const anomalies: JobSuccessRateAnomaly[] = [];
  for (const [jobId, runsRaw] of byJob) {
    // 2026-12-01（第三版修正）: VERIFIED有些job（例如ETF_PREMIUM_DISCOUNT_SYNC）的failed欄位
    // 是跨run累積計數，不是「這次run失敗幾筆」——該job某次run attempted=358、completed=358
    // （這次run全部成功），但failed卻記錄著5118（遠大於attempted，是歷史累積值），直接拿來算
    // 失敗率會得出荒謬的負成功率、誤判成異常。failed > attempted本身就是不可信任這個run的
    // failed欄位的訊號，直接排除這種run，不納入判斷，避免被單一job自己的計數慣例誤導。
    const runs = runsRaw.filter((r) => r.failed <= r.attempted);
    if (runs.length < minRunsInWindow) continue;
    const successRates = runs.map((r) => (r.attempted > 0 ? (1 - r.failed / r.attempted) * 100 : 100));
    const avg = successRates.reduce((a, b) => a + b, 0) / successRates.length;
    const belowThresholdCount = successRates.filter((r) => r < successRateThresholdPct).length;
    if (avg < successRateThresholdPct && belowThresholdCount >= Math.ceil(runs.length * 0.6)) {
      anomalies.push({
        jobId,
        windowRuns: runs.length,
        avgSuccessRatePct: Math.round(avg * 10) / 10,
        worstRunSuccessRatePct: Math.round(Math.min(...successRates) * 10) / 10,
        lastRunAt: runs[0]?.startedAt ?? null,
      });
    }
  }
  return anomalies.sort((a, b) => a.avgSuccessRatePct - b.avgSuccessRatePct);
}
