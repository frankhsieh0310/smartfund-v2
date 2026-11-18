// 配息試算 2.0 — 幣別正規化（override E，「資料來源原則」runtime path）。
//
// fund_distribution_observations.distribution_currency 欄位混用 ISO 碼跟中文幣別名稱
// （2026-11-18 資料盤點：近12個月144,259筆中40.5%是中文字串）。這裡只在「計算當下」把
// 中文字串翻成 ISO 碼，完全不改資料庫欄位本身 —— DB 寫入另外走
// review-output/*currency_normalization_db_write_PROPOSAL.sql（本次僅撰寫，未執行）。
//
// 字典內容來自 2026-11-18 對 fund_distribution_observations.distribution_currency 做的
// 現場 DISTINCT 查詢（node --env-file=mcs-deploy/.env 唯讀 SELECT），結果恰好等於 override E
// 預先列出的 10 個中文幣別名稱，沒有發現其他未知字串：
//   美元/USD 37,598 筆、澳幣/AUD 12,406 筆、南非幣/ZAR 6,549 筆、歐元/EUR 5,807 筆、
//   日幣/JPY 4,269 筆、英鎊/GBP 218 筆、紐西蘭幣/NZD 197 筆、加幣/CAD 197 筆、
//   瑞士法郎/CHF 115 筆、瑞典幣/SEK 17 筆（VERIFIED，2026-11-18 現場查詢）。
export const CHINESE_CURRENCY_NAME_TO_ISO: Readonly<Record<string, string>> = {
  "美元": "USD",
  "澳幣": "AUD",
  "南非幣": "ZAR",
  "歐元": "EUR",
  "日幣": "JPY",
  "英鎊": "GBP",
  "紐西蘭幣": "NZD",
  "紐幣": "NZD", // 其他程式（domesticYahooMappingBackfill.ts）既有用法，一併收錄避免漏譯
  "加幣": "CAD",
  "瑞士法郎": "CHF",
  "瑞典幣": "SEK",
  "人民幣": "CNY",
  "港幣": "HKD",
  "新台幣": "TWD",
  "新臺幣": "TWD",
};

const ISO_CODE_PATTERN = /^[A-Z]{3}$/;

export type CurrencyNormalizationResult = {
  currencyIso: string | null; // null 代表無法判斷，呼叫端必須視為 CURRENCY_INCONSISTENT
  wasNormalized: boolean; // true 代表原文不是 ISO 碼、經過中文→ISO翻譯
};

export function normalizeCurrencyToIso(raw: string): CurrencyNormalizationResult {
  const trimmed = raw.trim();
  if (ISO_CODE_PATTERN.test(trimmed)) {
    return { currencyIso: trimmed, wasNormalized: false };
  }
  const mapped = CHINESE_CURRENCY_NAME_TO_ISO[trimmed];
  if (mapped) {
    return { currencyIso: mapped, wasNormalized: true };
  }
  return { currencyIso: null, wasNormalized: false };
}
