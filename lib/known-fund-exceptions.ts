// 2026-11-29（使用者核准，新加坡大華黃金及綜合基金重複被discovery加回Yahoo mapping根因修正）：
// 單一共用的「已知無法解析代碼的基金」清單——原本只有 lib/daily-health-report/checks.ts 的
// CORE_UNIVERSE_FUND_KNOWN_EXCEPTION_IDS 在用（排除每日核心母體覆蓋率紅燈），但
// lib/offshore-nav-sync/discoverMapping.ts 的每日Yahoo mapping重建完全不知道這份清單存在：
// 使用者今天上午手動把這檔基金從Yahoo mapping移除（offshore_fund_yahoo_fundid_mapping從
// 4,876變4,875，交易已提交），discovery下一輪又把它當成「還沒mapping過的候選」重新搜尋、
// 寫回Yahoo mapping（4,875變回4,876）——跟2026-10-31新加坡大華另外2檔「Yahoo exact match
// 指向錯誤id」是同一種「discovery每輪都會把手動移除的壞mapping重新加回去」模式，但原因不同：
// 這檔是VERIFIED查無任何可用代碼/即時來源（funds.code、data_source都是null，Yahoo/TDCC/
// SITCA三方都查無），改由集保（TDCC）官方CSV資料更新，根本不該被Yahoo mapping discovery
// 考慮。抽成這個共用模組，兩處都從這裡讀同一份清單，之後只要維護一個地方；新增例外時必須附
// VERIFIED的查證依據（哪三個來源都查過、結果是什麼），不得只因為暫時查不到就隨意加入。
export const KNOWN_UNRESOLVABLE_FUND_IDS: ReadonlySet<string> = new Set([
  // 新加坡大華黃金及綜合基金(美元)，ISIN SG9999001143 —— funds.code/data_source都是null，
  // 深查過Yahoo/TDCC/SITCA三方都查無這檔基金可用的即時報價/對照代碼（調查過程見repo根目錄
  // scratch_singapore_uob_gold_fix.sql）。改由集保官方資料更新，不是Yahoo mapping discovery
  // 或每日覆蓋率檢查的bug。
  "2cd4c4c8-32b7-4cea-8ad0-bb43730e6de5",
]);
