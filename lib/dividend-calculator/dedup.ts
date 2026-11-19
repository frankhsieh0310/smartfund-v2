// 配息試算 2.0 — 配息事件去重（9項審查批次 item 二，2026-11-19）。
//
// 2026-11-19 資料盤點 VERIFIED（即時對 etf_distribution_events 全表查詢）：全表 58,501 筆裡有
// 1,205 組 (etf_id, share_class_id, ex_date) 重複（每組都剛好是2筆，不是3筆以上），全部都是
// 「同一檔ETF、同一個除息日」被兩個不同資料來源各寫入一筆：1,154組是
// ISHARES_OFFICIAL_PRODUCT_DISTRIBUTIONS vs YAHOO_CHART，42組是TPEX_EX_DIVIDEND_NOTICE vs
// YAHOO_CHART，9組是TWSE_EX_DIVIDEND_NOTICE vs YAHOO_CHART——這是同一筆真實配息被兩條抓取
// 管線各記了一次（lib/yahoo/etfHistory.ts 的註解本身就講了：YAHOO_CHART 是額外補的，刻意
// 不覆蓋既有的官方來源，兩者用不同source值共存在同一個UNIQUE KEY底下，所以資料庫層級不會
// 擋掉）。1,205組裡只有63組兩個來源金額完全相同，其餘1,142組金額有微小差異（例如iShares官方
// 0.1720 vs Yahoo圖表解析出來的0.172388）——這正是這裡要解決的問題：引擎如果不去重，會把
// 同一筆配息的兩個來源都算進annualDistributionTwdPerUnit，整年配息被重複計入一次。
//
// 去重鍵：同一商品內，「除息日」完全相同就視為同一筆真實配息事件（不看source/sourceRecordId，
// 那是資料庫唯一鍵的一部分，用意是「同一來源不要匯入兩次」，不是用來分辨「這是不是同一筆
// 真實配息」）。
//
// 保留規則（資料有verificationStatus欄位時用它做依據，FUND的fund_distribution_observations
// 沒有這個欄位，一律落到規則2）：
//   1. verificationStatus 判定為「已驗證」（目前資料庫看到的值是 "SOURCE_VERIFIED"；凡不是以
//      "SOURCE_PARSED" 開頭的狀態都視為優先於 SOURCE_PARSED）的事件，優先於只是「來源解析」
//      （SOURCE_PARSED）的事件——即時查證過，資料庫裡1,205組重複，100%都是官方／交易所公告
//      來源（verificationStatus=SOURCE_VERIFIED 或本身就是官方公告類source）贏過YAHOO_CHART
//      （SOURCE_PARSED），沒有看到反例。
//   2. verificationStatus 缺或相同時：用 source 的固定優先序——"YAHOO_CHART" 視為最低優先
//      （圖表反解析出來的次級來源），任何其他 source 都優先於它。
//   3. 上述都打平時：用 eventId 字串排序取最前面那筆，純粹為了「同一組輸入每次都得到同一個
//      結果」的確定性，沒有業務含義（真的走到這一步代表兩個來源完全沒資料能分高下）。
export type DedupableEvent = {
  eventId: string;
  exDate: Date;
  source: string;
  verificationStatus?: string | null;
};

const LOWEST_PRIORITY_SOURCE = "YAHOO_CHART";

function isVerified(status: string | null | undefined): boolean {
  if (!status) return false;
  return !status.startsWith("SOURCE_PARSED");
}

/** 分數越大越優先保留；只用於同一組重複事件之間的相對比較，沒有絕對意義。 */
function priorityScore(e: DedupableEvent): number {
  let score = 0;
  if (isVerified(e.verificationStatus)) score += 2;
  if (e.source !== LOWEST_PRIORITY_SOURCE) score += 1;
  return score;
}

function pickWinner<T extends DedupableEvent>(a: T, b: T): T {
  const sa = priorityScore(a);
  const sb = priorityScore(b);
  if (sa !== sb) return sa > sb ? a : b;
  // 規則3：完全打平，eventId字串排序取最前面那筆（確定性 tie-break，無業務含義）。
  return a.eventId <= b.eventId ? a : b;
}

/**
 * 同一商品內，依「除息日」(ISO yyyy-mm-dd) 去重；輸出順序與輸入相對順序一致（第一次出現該
 * 除息日的位置）。不改動事件內容，只決定「這個除息日留哪一筆」。
 */
export function dedupeByExDate<T extends DedupableEvent>(events: readonly T[]): T[] {
  const winners = new Map<string, T>();
  const order: string[] = [];
  for (const e of events) {
    const key = e.exDate.toISOString().slice(0, 10);
    const existing = winners.get(key);
    if (!existing) {
      winners.set(key, e);
      order.push(key);
    } else {
      winners.set(key, pickWinner(existing, e));
    }
  }
  return order.map((key) => winners.get(key)!);
}
