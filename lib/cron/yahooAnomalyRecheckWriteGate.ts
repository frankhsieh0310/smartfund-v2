// 2026-12-19（第十九輪項目五之3）：預設關閉，只比對不寫入；需使用者核准後把
// YAHOO_ANOMALY_RECHECK_WRITE 設成 "on" 才會真正把 stocks.status 改回 ACTIVE。
export function isYahooAnomalyRecheckWriteEnabled(): boolean {
  return process.env.YAHOO_ANOMALY_RECHECK_WRITE?.trim() === "on";
}
