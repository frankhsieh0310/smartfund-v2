// 2026-12-01（功能與數據完整度總盤點，第二步補齊第1項）: resolveStockId() 對帶句點的symbol
// （例如"2330.TW"）在ORDER BY子句注入了裸整數常數0，被Postgres當成「依第0個SELECT欄位排序」
// （ORDER BY的整數常數＝欄位序號，不是常數值），導致 "ORDER BY position 0 is not in select list"
// 直接炸掉——這條路徑正是asset詳情頁「帶period參數」的歷史股價/技術分析查詢在用的，所以凡是
// TWSE/TPEx這類yahoo_symbol帶句點的股票，一查圖表就500。修法是用`(1 = 0)`這種運算式常數取代
// 裸的`0`，Postgres才不會把它當欄位序號解析。這個測試直接打正式資料庫（唯讀SELECT），對一支
// TWSE股票同時用「帶句點symbol」和「UUID」兩種key呼叫getStockHistory()，確認都不會丟例外。
import assert from "node:assert/strict";
import { getStockHistory } from "../stockService.ts";

function test(name: string, fn: () => Promise<void>) {
  return fn().then(
    () => console.log(`PASS: ${name}`),
    (e) => { console.log(`FAIL: ${name} — ${(e as Error).message}`); process.exitCode = 1; },
  );
}

// 2026-12-02（VERIFIED，修正可執行性，不是改測試內容）：package.json沒有"type":"module"，
// 這個檔案原本在最外層用top-level await——用plain `npx tsx <file>`跑esbuild預設轉成CJS輸出時
// 會直接報錯「Top-level await is currently not supported with the "cjs" output format」，也就是
// 這份測試從寫好那天起就沒有真的被成功執行過一次。包成一個async main()立即呼叫，避開CJS轉譯
// 對top-level await的限制，不改動測試本身的邏輯或斷言。
async function main() {
  await test("getStockHistory with a dotted Yahoo symbol (TWSE) does not throw", async () => {
    const res = await getStockHistory("2330.TW", { pageSize: 5 });
    assert.ok(Array.isArray(res.data), "expected data array");
    assert.ok(res.data.length > 0, "expected at least one history row for 2330.TW");
  });

  await test("getStockHistory with a UUID key still works (regression guard)", async () => {
    // 2330.TW 在 stocks 表的id — 來自之前稽核直查的正式環境值,僅作唯讀SELECT使用。
    const res = await getStockHistory("cc3a32e6-6770-4b5c-bbb1-c73eabf33290", { pageSize: 5 });
    assert.ok(Array.isArray(res.data), "expected data array");
    assert.ok(res.data.length > 0, "expected at least one history row");
  });
}

main().then(() => process.exit());
