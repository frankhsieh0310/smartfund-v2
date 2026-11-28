// 2026-11-27（使用者核准，上架前必修：中國A股+14個海外市場技術指標停更）。這個模組大部分函式
// 需要真正的Prisma連線（findStaleStocksByCountry/refreshStockTechnical直接查DB），這裡只測
// 不碰DB、純邏輯的部分：GLOBAL_TECHNICAL_MARKETS這個常數本身的形狀，以及findStaleGlobalStocks
// 對未知market的檢查——這個檢查在呼叫Prisma之前就會同步丟錯，所以可以安全測試，不會真的打DB。
import assert from "node:assert/strict";
import { GLOBAL_TECHNICAL_MARKETS, findStaleGlobalStocks, computeTechnicalSeries, type PricePoint } from "../stockTechnicalDaily.ts";

function test(name: string, fn: () => Promise<void> | void) {
  const p = Promise.resolve().then(fn);
  p.then(
    () => console.log(`PASS: ${name}`),
    (e) => { console.log(`FAIL: ${name} — ${(e as Error).message}`); process.exitCode = 1; },
  );
  return p;
}

(async () => {
  test("GLOBAL_TECHNICAL_MARKETS: covers US+15個市場（合併成單一輪轉排程後，US也併入同一輪轉清單）", () => {
    const expected = ["US", "CN", "JP", "KR", "HK", "AU", "SG", "SE", "ES", "IT", "DE", "GB", "FR", "NL", "CH", "CA"];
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

  // 2026-11-28（使用者核准，上架前必修：海外市場缺高/低價時整天被跳過）: 這組測試用合成資料
  // 直接檢查修正後的行為，不碰DB——跟正式資料的比對改用 scratch_verify_technical_fix.mjs
  // （已用台股3檔+美股3檔跑過，TW完全0差異、US只有從「第一個缺高低價的日期」開始因為該日收盤
  // 價被納入均線/EMA/RSI/布林通道窗口才改變，符合預期，不是回歸）。
  function makePrice(dateStr: string, close: number, high: number | null, low: number | null): PricePoint {
    return { date: new Date(dateStr), close, high, low };
  }

  test("computeTechnicalSeries: 缺高低價的那天，收盤價類指標照常算出數值，KD/ATR留空", () => {
    const dates = Array.from({ length: 30 }, (_, i) => `2026-01-${String(i + 1).padStart(2, "0")}`);
    const prices: PricePoint[] = dates.map((d, i) => {
      const close = 100 + i;
      // 第20天（index 19）缺高低價，模擬海外市場高低價晚到。
      if (i === 19) return makePrice(d, close, null, null);
      return makePrice(d, close, close + 1, close - 1);
    });
    const rows = computeTechnicalSeries(prices);
    const missingDayRow = rows.find((r) => r.date === dates[19]);
    assert.ok(missingDayRow, "缺高低價的那天也應該有輸出列，不能整列被跳過");
    assert.equal(missingDayRow!.kdK, null, "缺高低價的那天KD應該留空");
    assert.equal(missingDayRow!.kdD, null, "缺高低價的那天KD應該留空");
    assert.equal(missingDayRow!.atr14, null, "缺高低價的那天ATR應該留空");
    assert.notEqual(missingDayRow!.ma5, null, "缺高低價的那天MA5應該照常算出來（只需收盤價）");
    assert.notEqual(missingDayRow!.rsi14, null, "缺高低價的那天RSI應該照常算出來（只需收盤價）");

    // 後面一天（高低價齊全）的KD/ATR應該能從「有高低價的子序列」接續算出來，不會因為中間缺一天
    // 就永遠空白。
    const nextDayRow = rows.find((r) => r.date === dates[20]);
    assert.notEqual(nextDayRow!.kdK, null, "缺高低價那天之後、高低價恢復的日子，KD應該能繼續算出來");
  });

  test("computeTechnicalSeries: 高低價全部齊全時，輸出跟只看收盤價的數量/日期完全一致（不因為修正而漏算任何一天）", () => {
    const dates = Array.from({ length: 10 }, (_, i) => `2026-02-${String(i + 1).padStart(2, "0")}`);
    const prices: PricePoint[] = dates.map((d, i) => makePrice(d, 50 + i, 51 + i, 49 + i));
    const rows = computeTechnicalSeries(prices);
    assert.equal(rows.length, dates.length - 4, "前4天因為暖身期被略過，其餘每一天都要有輸出");
    for (const row of rows) {
      assert.notEqual(row.ma5, null);
    }
  });
})();
