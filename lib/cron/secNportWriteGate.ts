// 2026-12-18（第十八輪項目四之3）：仿照 stockTechnicalWriteGate.ts 的 shadow-mode 慣例，預設
// 關閉，只掃描比對差異、不寫入 holdings；需使用者核准後把 SEC_NPORT_SYNC_WRITE 設成 "on" 才會
// 真正覆寫。XXX_WRITE 讀取一律先 .trim() 再比較，避免環境變數帶多餘字元導致判斷永遠失效
// （全域規則，2026-10-25事故教訓）。
export function isSecNportSyncWriteEnabled(): boolean {
  return process.env.SEC_NPORT_SYNC_WRITE?.trim() === "on";
}
