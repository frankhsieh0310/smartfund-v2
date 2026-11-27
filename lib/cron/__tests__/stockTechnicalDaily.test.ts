// 2026-11-27（使用者核准，上架前必修：中國A股+14個海外市場技術指標停更）。這個模組大部分函式
// 需要真正的Prisma連線（findStaleStocksByCountry/refreshStockTechnical直接查DB），這裡只測
// 不碰DB、純邏輯的部分：GLOBAL_TECHNICAL_MARKETS這個常數本身的形狀，以及findStaleGlobalStocks
// 對未知market的檢查——這個檢查在呼叫Prisma之前就會同步丟錯，所以可以安全測試，不會真的打DB。
import assert from "node:assert/strict";
import { GLOBAL_TECHNICAL_MARKETS, findStaleGlobalStocks } from "../stockTechnicalDaily.ts";

function test(name: string, fn: () => Promise<void> | void) {
  const p = Promise.resolve().then(fn);
  p.then(
    () => console.log(`PASS: ${name}`),
    (e) => { console.log(`FAIL: ${name} — ${(e as Error).message}`); process.exitCode = 1; },
  );
  return p;
}

(async () => {
  test("GLOBAL_TECHNICAL_MARKETS: covers all 15 markets per 2026-11-27使用者指示（CN/JP/KR/HK/AU/SG/SE/ES/IT/DE/GB/FR/NL/CH/CA）", () => {
    const expected = ["CN", "JP", "KR", "HK", "AU", "SG", "SE", "ES", "IT", "DE", "GB", "FR", "NL", "CH", "CA"];
    assert.deepEqual(Object.keys(GLOBAL_TECHNICAL_MARKETS).sort(), expected.sort());
    // 每個市場至少要有一個country字串，不能是空陣列（空陣列會讓WHERE country = ANY('{}')永遠
    // 比對不到任何row，整個market悄悄變成no-op，不會報錯但也完全沒在跑）。
    for (const [market, countries] of Object.entries(GLOBAL_TECHNICAL_MARKETS)) {
      assert.ok(countries.length > 0, `${market} has an empty countries list`);
    }
  });

  test("findStaleGlobalStocks: rejects an unknown market before touching the DB (no DATABASE_URL needed for this assertion)", async () => {
    await assert.rejects(
      () => findStaleGlobalStocks("ZZ", 10, null),
      /UNKNOWN_GLOBAL_TECHNICAL_MARKET:ZZ/,
    );
  });
})();
