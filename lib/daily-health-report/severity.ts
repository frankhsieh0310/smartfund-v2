// 2026-11-05（使用者核准定案前的草案，待使用者確認對照表後才算 DEFINITIVE）: 健康報告三級分類。
//
// 分級規則（使用者原話，逐條對應到下面的程式邏輯）：
//   1. 嚴重 BLOCKING：使用者會看到錯誤資料，或核心功能壞掉。包括價格、淨值、持股寫錯；核心資料
//      停在舊日期但畫面沒有標示；反查、持股透視、比較、搜尋跑不出結果。
//   2. 一般 MINOR：次要欄位缺漏或延遲，且畫面已顯示「更新中」或最後更新日期。包括經理人、費率、
//      配置、期間報酬率的缺漏；排程重試後成功；非核心排程偶發逾時但當天有補上。
//   3. 外部 EXTERNAL：來源本身沒更新、來源擋連線（含 MoneyDJ 的 EXTERNAL_DELAY）、來源休市，且
//      系統已自動處理、畫面沒有顯示錯誤資料。
//   規則三（保守原則）：只要使用者有可能看到錯的數字，就一律歸成 BLOCKING，不准為了過關降級。
//
// 2026-11-05（使用者核准修正，取代前一版用 jobId 白名單判斷「核心排程」的做法）: BLOCKING 要看
// 「資料結果」，不是看「排程有沒有失敗」。這份報告本來就有兩種不同性質的檢查：
//   - 資料結果型（COVERAGE/ACTIVE_ETF_OFFICIAL_HOLDINGS_GAP/ETF_HISTORY_GAP/FRESHNESS/
//     TW_EXCHANGE_WIDE_DATA_GAP/ETF_DATA_SOURCE_GAP/各種 MISMATCH/幣別/新基金建檔失敗等）——
//     每一種都是「直接去比對使用者實際會看到的資料 vs 官方最新資料」，SYSTEM 證據本身就等於
//     「使用者此刻看到的是錯的或舊的資料」，符合 BLOCKING 的定義。
//   - 排程症狀型（PIPELINE 的 run-log 判斷、LOCAL_SCHEDULE_NOT_REPORTED）——這些只能證明「某支
//     排程這次跑失敗/卡住/逾時/本機沒回報」，不能證明使用者畫面上的資料真的是錯的：排程失敗後
//     可能下一次就補上了，或者同一份資料本來就有別的排程/來源在供應。如果排程症狀對應的資料
//     真的落後，上面那些資料結果型檢查會獨立偵測到、自己產生一筆 BLOCKING——不需要排程症狀型
//     也跟著升級，那樣會變成同一個落後用兩筆異常重複計分，而且排程「失敗」本身常常不代表資料
//     「真的」落後（例如 checkPipelineRunLog 的 hadFullPassToday/LAST_RUN_PARTIAL 邏輯本身已經
//     對「隔天補上」做了寬容）。所以 PIPELINE 跟 LOCAL_SCHEDULE_NOT_REPORTED 的 SYSTEM 證據一律
//     MINOR（排程本身的健康度/人工追查線索，仍然要列出來，只是不升級成上架門檻）。
//
// 分級順序：
//   (a) anomaly.category === 'EXTERNAL_DELAY' 一律 EXTERNAL（這個 category 本身在 checks.ts /
//       route.ts 裡已經是「有證據」才會標上去的——官方自己的資料也還是舊的，或對方回了
//       401/403/429——不是我方猜測，直接對應使用者定義的 EXTERNAL。
//   (b) category === 'SYSTEM' 的，依 anomaly.type 分類：資料結果型 type → BLOCKING；
//       排程症狀型（PIPELINE、LOCAL_SCHEDULE_NOT_REPORTED）→ MINOR。
export type Severity = "BLOCKING" | "MINOR" | "EXTERNAL";

// 資料結果型：每一種都是直接拿使用者會看到的資料去跟官方/來源最新資料比對出來的證據，SYSTEM
// 分類本身就代表「此刻顯示的是錯的或舊的資料」。
const BLOCKING_ANOMALY_TYPES = new Set([
  "MONEYDJ_PARSE_FAILED", "MONEYDJ_NAME_ONLY_NO_WEIGHT", // 持股解析失敗/只剩名稱沒權重=持股寫錯
  "ETF_DATA_SOURCE_GAP", // 新代碼完全沒有價格來源=該檔核心功能壞掉
  "TW_EXCHANGE_WIDE_DATA_GAP", // 全交易所價格缺口（官方有資料、我們沒有）
  "ACTIVE_ETF_OFFICIAL_HOLDINGS_GAP", // 主動式ETF持股停在舊資料（本類型只有SYSTEM才會走到這裡，EXTERNAL_DELAY在(a)已經分流）
  "ETF_HISTORY_GAP", // 價格歷史落後同交易所peer（本類型只有SYSTEM證據才會走到這裡）
  "COVERAGE", // 只有 core_universe_fund/core_universe_etf 的 SYSTEM 證據才會走到這裡
  "YAHOO_TW_RETURN_MISMATCH", "FRED_COMMODITY_MISMATCH", "TDCC_DIVIDEND_MISMATCH", // 規則三：已證實數值對不起來
  "FUND_CURRENCY_OFFICIAL_MISMATCH", "FUND_CURRENCY_INVALID_FORMAT", // 幣別錯誤=顯示的金額單位可能是錯的
  // 2026-11-16：NEW_FUND_ISIN_NAME_CONFLICT改名為NEW_FUND_RENAME_CANDIDATE（見route.ts同日
  // 註解）——語意不變（同ISIN+同代碼、名稱被官方換過，使用者畫面上可能還顯示舊名稱），維持BLOCKING。
  "NEW_FUND_CREATE_FAILED", "NEW_FUND_RENAME_CANDIDATE", "YAHOO_FUND_CURRENCY_UNRESOLVED",
  "RETAIL_RESTRICTED_ETF_COUNT_DROPPED", // 應排除的商品變回可購買=誤導使用者可購買性
  "STOCK_TECHNICAL_LAG", // 2026-11-05: 價格已經有新一天、技術指標還停在舊日期=使用者看到的技術分析可能是舊的
  "FUND_HOLDINGS_LAG", // 2026-11-05: 當月已有≥50%基金拿到月底資料時，剩下還沒到位的才算異常
  // 2026-11-27：門檔本身就是「落後超過10個交易日」，已經證明是持續性問題（不是單次run的
  // 暫時性落差），不需要像STOCK_TECHNICAL_LAG那樣再等「連續2天」才升級成BLOCKING——這個
  // 檢查一偵測到就直接BLOCKING。
  "STOCK_TECHNICAL_SEVERE_LAG",
]);
const CORE_FRESHNESS_LABELS = new Set(["tw_stock_price", "domestic_fund_nav"]);

// 排程症狀型：只證明「這支排程這次有異狀」，不是直接的資料結果證據——一律 MINOR（仍然列出來，
// 但不擋上架）。
const SCHEDULE_SYMPTOM_TYPES = new Set(["PIPELINE", "LOCAL_SCHEDULE_NOT_REPORTED"]);

// 2026-11-13（使用者核准定案，每日健康報告通知規則第4項）: 「覆蓋率在98%以上、影響範圍很小」
// 的COVERAGE異常不該用紅燈（BLOCKING）通知——紅燈要留給「使用者會直接看到錯誤、或主要功能
// 壞掉」的狀況，缺幾檔在幾千檔母體裡不符合這個門檻。COVERAGE的reason固定是
// `COVERAGE_${pct.toFixed(1)}PCT`格式（見checks.ts的evaluateCoverage等函式），這裡解析出數字。
// 解析不出數字（理論上不會發生，但防禦性地）維持保守原則，當作沒有這個資訊，繼續走BLOCKING。
const LOW_IMPACT_COVERAGE_THRESHOLD_PCT = 98;
export function parseCoveragePct(reason: string | null | undefined): number | null {
  const m = reason?.match(/^COVERAGE_([\d.]+)PCT$/);
  return m ? Number(m[1]) : null;
}
export function isLowImpactCoverageGap(anomaly: { type: string; reason?: string | null }): boolean {
  if (anomaly.type !== "COVERAGE") return false;
  const pct = parseCoveragePct(anomaly.reason);
  return pct != null && pct >= LOW_IMPACT_COVERAGE_THRESHOLD_PCT;
}

// 2026-11-16（使用者核准，第三項告警降噪）: 個股技術指標落後只有連續2天以上偵測到才算真的
// BLOCKING（會被推播、列在明細裡）——單一天的落後很可能只是這次run剛好卡在價格跟技術指標
// 寫入的中間、下一次run自己就補上，不該立刻推播。consecutiveDays由route.ts算好（用跟
// 「已連續N天」顯示同一套countConsecutiveDays機制）放進anomaly物件；沒有這個欄位時保守地當
// 第1天處理（降級，不升級），避免舊資料/測試資料缺欄位時意外被拉高成BLOCKING。
const CONSECUTIVE_DAY_GATED_TYPES: Record<string, number> = {
  STOCK_TECHNICAL_LAG: 2,
};

/** anomaly 是 route.ts `anomalies` 陣列裡的單筆物件（已經有 type/category，部分有 jobId/label）。
 *  沒列進 BLOCKING_ANOMALY_TYPES 的其他 type 預設 MINOR（白名單式「資料結果才升級」，避免遺漏
 *  判斷時意外被歸到最嚴重那一級）。*/
export function classifySeverity(anomaly: { type: string; category?: string; jobId?: string; label?: string; reason?: string | null; consecutiveDays?: number }): Severity {
  if (anomaly.category === "EXTERNAL_DELAY") return "EXTERNAL";
  if (SCHEDULE_SYMPTOM_TYPES.has(anomaly.type)) return "MINOR";
  if (anomaly.type === "FRESHNESS") {
    return anomaly.label && CORE_FRESHNESS_LABELS.has(anomaly.label) ? "BLOCKING" : "MINOR";
  }
  if (isLowImpactCoverageGap(anomaly)) return "MINOR";
  const requiredConsecutiveDays = CONSECUTIVE_DAY_GATED_TYPES[anomaly.type];
  if (requiredConsecutiveDays && (anomaly.consecutiveDays ?? 1) < requiredConsecutiveDays) return "MINOR";
  if (BLOCKING_ANOMALY_TYPES.has(anomaly.type)) return "BLOCKING";
  return "MINOR";
}

// 2026-11-05（使用者核准，Telegram推送改版）：單一個「問題」跨天比對是否持續存在的穩定key——
// 跟 summarizeSeverity() 原本內嵌的 label 邏輯完全相同，抽出來讓 route.ts 可以用同一套規則比對
// 「今天的BLOCKING」跟「昨天存檔的BLOCKING」是不是同一個問題（不比對清單內個別項目，例如
// MONEYDJ_PARSE_FAILED今天少了一檔、多了一檔，仍然算同一個「問題」持續存在）。
export function anomalyFingerprint(anomaly: { type: string; jobId?: string; label?: string }): string {
  return anomaly.jobId ? `${anomaly.type}:${anomaly.jobId}` : anomaly.label ? `${anomaly.type}:${anomaly.label}` : anomaly.type;
}

/** 整份報告（anomalies 陣列）彙總成三級筆數，給 buildDailySummary 跟上架判斷共用。*/
export function summarizeSeverity(anomalies: Array<{ type: string; category?: string; jobId?: string; label?: string; reason?: string | null }>): {
  blocking: number; minor: number; external: number;
  blockingItems: string[]; minorItems: string[]; externalItems: string[];
} {
  const blockingItems: string[] = [];
  const minorItems: string[] = [];
  const externalItems: string[] = [];
  for (const a of anomalies) {
    const sev = classifySeverity(a);
    const label = anomalyFingerprint(a);
    if (sev === "BLOCKING") blockingItems.push(label);
    else if (sev === "EXTERNAL") externalItems.push(label);
    else minorItems.push(label);
  }
  return {
    blocking: blockingItems.length, minor: minorItems.length, external: externalItems.length,
    blockingItems, minorItems, externalItems,
  };
}

// 2026-11-05（使用者核准，Telegram推送第二版——合併「摘要」跟「即時推送」成一則訊息）：BLOCKING
// 明細裡要標「已連續N天」，N要數到底連續幾天，不是只看昨天一天。historicalBlockingSetsNewestFirst
// 是「今天以前」每一天的BLOCKING fingerprint集合，由新到舊排序（[0]=昨天，[1]=前天……），route.ts
// 從production_scheduler_runs.details.anomalies逐日重算。從最近一天開始往回數，只要連續存在就
// +1，一遇到缺席（或沒有更舊的資料）就停止——回傳值已經把「今天」算進去（起始值1）。
export function countConsecutiveDays(fingerprint: string, historicalBlockingSetsNewestFirst: Set<string>[]): number {
  let days = 1; // 今天
  for (const set of historicalBlockingSetsNewestFirst) {
    if (set.has(fingerprint)) days++;
    else break;
  }
  return days;
}
