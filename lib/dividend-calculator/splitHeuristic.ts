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
// 2026-11-18 VERIFIED（12 檔 ETF 全量觸發案例逐檔查證）：槓桿／反向 ETF 的單日 >40% 波動是
// 該類商品「每日目標倍數」設計下的正常表現（追蹤標的本身的日內大幅波動 x2，不是分割）。
// 本資料庫 etfs.category 欄位是結構化欄位（不是自由文字/商品名稱比對），且 Morningstar 式
// 分類法下 "Trading--Leveraged*" / "Trading--Inverse*" 這組前綴本身就是乾淨、可靠的槓桿／反向
// 標記（查證過 Trading--Inverse Debt／Trading--Leveraged Commodities／Trading--Inverse Equity／
// Trading--Inverse Commodities／Trading--Leveraged Debt／Trading--Leveraged Equity／
// Trading--Inverse Equity 等既有分類值，確認每一個都是真正的槓桿或反向商品）。
//
// 刻意不納入 "Trading--Miscellaneous"：這個分類混了真正槓桿／反向的加密貨幣商品（例如
// XRPT「2x XRP ETF」、XXRP「Teucrium 2x Long Daily XRP ETF」）跟明顯不是槓桿的商品（例如
// Roundhill 系列 WeeklyPay 週配息 ETF、UUP 美元指數基金），用這個分類值整批排除會誤放過
// 真正的分割。沒有更細的欄位可以分辨 Trading--Miscellaneous 底下誰是誰，所以寧可讓 XRPT/
// XXRP 這類商品繼續被啟發式標記（使用者人工判斷），也不要用不可靠的分類值排除。
const LEVERAGED_OR_INVERSE_CATEGORY_PREFIXES = ["Trading--Leveraged", "Trading--Inverse"];

export function isReliablyLeveragedOrInverseCategory(category: string | null | undefined): boolean {
  if (!category) return false;
  return LEVERAGED_OR_INVERSE_CATEGORY_PREFIXES.some((prefix) => category.startsWith(prefix));
}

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
