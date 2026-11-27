// Same shadow-mode pattern as the other write gates this round -- default OFF, only the exact
// string "on" opens it. Per instruction: left off until the final consolidated deploy.
export function isStockTechnicalSyncWriteEnabled(): boolean {
  return process.env.STOCK_TECHNICAL_SYNC_WRITE?.trim() === "on";
}

// 2026-10-24（選股反查第一階段：技術指標擴充到美股）: 獨立的 write gate，先 shadow mode 驗證
// US stale-stock 掃描與計算邏輯正確，再由使用者核准開啟真正寫入——跟 TW 那組 gate 分開，互不
//影響，TW 已經在正常運作的每日更新不會被這次改動打斷。
export function isStockTechnicalSyncWriteEnabledUs(): boolean {
  return process.env.STOCK_TECHNICAL_SYNC_WRITE_US?.trim() === "on";
}

// 2026-11-27（使用者核准，上架前必修：其他15個海外市場技術指標停更）：同一套shadow-mode慣例，
// 跟TW/US的gate分開——這15個市場共用一個flag（不是15個獨立flag），因為使用者的指示本身就是
// 「一次把這些市場都補上」，不是要分開個別核准每個市場；真的要個別關掉某個市場，之後可以再
// 拆開，這次先簡單。部署後預期維持OFF（shadow mode），等使用者核准、親自觸發回補時才會真的
// 寫入（見route.ts的說明——回補跟每日增量用同一個write gate，部署完成不代表立刻開始寫）。
export function isStockTechnicalSyncWriteEnabledGlobal(): boolean {
  return process.env.STOCK_TECHNICAL_SYNC_WRITE_GLOBAL?.trim() === "on";
}
