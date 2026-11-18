// 配息試算 2.0 — 股票分割／基金單位調整偵測「啟發式」（override C）。
//
// 2026-11-18 資料盤點 VERIFIED：全資料庫 schema 找不到任何官方分割/單位調整事件表，本輪
// 不新增資料來源。改用啟發式：觀察期間內若單日價格/淨值跌幅 > 40%，且當天沒有對應的配息
// 事件紀錄，就標記為「疑似分割或單位調整」。這只是啟發式、不是確認事實 —— 變數/註解刻意
// 用 SUSPECTED 字樣，但使用者看到的文案是 override C 指定的逐字文案（見 types.ts
// UNAVAILABLE_REASON_TEXT.SUSPECTED_SPLIT_OR_UNIT_ADJUSTMENT），不在這裡另外杜撰。
export type PricePoint = { date: string; price: number };

export const SUSPECTED_SPLIT_DROP_THRESHOLD = 0.4; // 單日跌幅 > 40%

export type SuspectedSplitFlag = {
  flagged: boolean;
  asOfDate: string | null; // 被標記出來的那一天（疑似分割生效日）
  priorPrice: number | null;
  flaggedPrice: number | null;
  dropRatio: number | null;
};

/**
 * @param priceSeries 依日期升序排列的價格/淨值序列（觀察期間內）。
 * @param distributionExDates 觀察期間內所有配息事件的除息日集合（"YYYY-MM-DD"）。
 *   當天如果剛好有配息事件，單日價格大跌通常是正常的除息效應，不應該被誤判為分割。
 */
export function detectSuspectedSplit(
  priceSeries: readonly PricePoint[],
  distributionExDates: ReadonlySet<string>,
): SuspectedSplitFlag {
  for (let i = 1; i < priceSeries.length; i++) {
    const prev = priceSeries[i - 1];
    const curr = priceSeries[i];
    if (!(prev.price > 0) || !(curr.price >= 0)) continue;
    const dropRatio = (prev.price - curr.price) / prev.price;
    if (dropRatio > SUSPECTED_SPLIT_DROP_THRESHOLD && !distributionExDates.has(curr.date)) {
      return { flagged: true, asOfDate: curr.date, priorPrice: prev.price, flaggedPrice: curr.price, dropRatio };
    }
  }
  return { flagged: false, asOfDate: null, priorPrice: null, flaggedPrice: null, dropRatio: null };
}
