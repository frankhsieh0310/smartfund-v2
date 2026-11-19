import assert from "node:assert/strict";
import { Prisma } from "@prisma/client";
import {
  calculateProduct, calculatePortfolio, computeAverageAllocation, sumAllocationPercent, isAllocationComplete,
  type ProductRawInput, type FxRateProvider,
} from "../engine.ts";
import { resolveObservationPeriod, listMonthKeysInPeriod } from "../period.ts";
import { normalizeCurrencyToIso } from "../currencyNormalization.ts";
import { classifyFundDistributionType, resolveDistributionClassForZeroRecordFund } from "../classification.ts";
import { detectSuspectedSplit, isReliablyLeveragedOrInverseCategory } from "../splitHeuristic.ts";
import { dedupeByExDate, resolveDistributionEventsByExDate } from "../dedup.ts";
import { inferDistributionFrequency, checkObservationPeriodCompleteness } from "../completenessCheck.ts";

function test(name: string, fn: () => void | Promise<void>) {
  const run = async () => {
    try { await fn(); console.log(`PASS: ${name}`); }
    catch (e) { console.log(`FAIL: ${name} — ${(e as Error).stack ?? e}`); process.exitCode = 1; }
  };
  pending.push(run());
}
const pending: Promise<void>[] = [];

const NOW = new Date("2026-11-18T00:00:00Z");
const PERIOD = resolveObservationPeriod(NOW);

const noFx: FxRateProvider = async () => null;
const fixedFx = (rate: string, pairSymbol = "USDTWD"): FxRateProvider =>
  async (currencyIso, date) => currencyIso === "TWD" ? { rate: "1", pairSymbol: "TWDTWD", rateDate: date.toISOString().slice(0, 10) } : { rate, pairSymbol, rateDate: date.toISOString().slice(0, 10) };

function baseEtfInput(overrides: Partial<ProductRawInput> = {}): ProductRawInput {
  return {
    productId: "etf-1",
    productType: "ETF",
    name: "測試ETF（0050）",
    currency: "TWD",
    priceOrNav: "100",
    priceDate: new Date("2026-11-10T00:00:00Z"),
    priceSource: "TEST",
    inceptionDate: new Date("2010-01-01T00:00:00Z"),
    distributionEvents: [
      { eventId: "e1", exDate: new Date("2026-01-15T00:00:00Z"), paymentDate: null, amount: "1.25", currency: "TWD", source: "TWSE", sourceUrl: null },
      { eventId: "e2", exDate: new Date("2026-07-15T00:00:00Z"), paymentDate: null, amount: "1.25", currency: "TWD", source: "TWSE", sourceUrl: null },
    ],
    priceSeries: [],
    ...overrides,
  };
}

test("period: resolves last 12 complete calendar months", () => {
  assert.equal(PERIOD.startIso, "2025-11-01");
  assert.equal(PERIOD.endIso, "2026-10-31");
  assert.equal(listMonthKeysInPeriod(PERIOD).length, 12);
  assert.equal(listMonthKeysInPeriod(PERIOD)[0], "2025-11");
  assert.equal(listMonthKeysInPeriod(PERIOD)[11], "2026-10");
});

test("currency normalization: ISO passthrough and Chinese-name translation", () => {
  assert.equal(normalizeCurrencyToIso("USD").currencyIso, "USD");
  assert.equal(normalizeCurrencyToIso("USD").wasNormalized, false);
  assert.equal(normalizeCurrencyToIso("美元").currencyIso, "USD");
  assert.equal(normalizeCurrencyToIso("美元").wasNormalized, true);
  assert.equal(normalizeCurrencyToIso("瑞典幣").currencyIso, "SEK");
  assert.equal(normalizeCurrencyToIso("不知道哪種幣").currencyIso, null);
});

test("classification: accumulating/distributing/unknown by name", () => {
  assert.equal(classifyFundDistributionType("某基金-累積型"), "ACCUMULATING");
  assert.equal(classifyFundDistributionType("某基金 Acc"), "ACCUMULATING");
  assert.equal(classifyFundDistributionType("某基金-月配息"), "DISTRIBUTING");
  assert.equal(classifyFundDistributionType("某基金 Mdis"), "DISTRIBUTING");
  assert.equal(classifyFundDistributionType("某基金"), "UNKNOWN");
  // override D: UNKNOWN 預設歸入 DISTRIBUTING-no-records 這個較保守的桶
  assert.equal(resolveDistributionClassForZeroRecordFund("某基金"), "DISTRIBUTING");
  assert.equal(resolveDistributionClassForZeroRecordFund("某基金-累積"), "ACCUMULATING");
});

test("split heuristic: flags a >40% single-day drop with no matching distribution event", () => {
  const series = [{ date: "2026-01-01", price: 100 }, { date: "2026-01-02", price: 50 }];
  const flag = detectSuspectedSplit(series, new Set());
  assert.equal(flag.flagged, true);
  assert.equal(flag.asOfDate, "2026-01-02");
});

test("split heuristic: same drop is NOT flagged when a distribution event lands on that date", () => {
  const series = [{ date: "2026-01-01", price: 100 }, { date: "2026-01-02", price: 50 }];
  const flag = detectSuspectedSplit(series, new Set(["2026-01-02"]));
  assert.equal(flag.flagged, false);
});

test("split heuristic: a <=40% drop is not flagged", () => {
  const series = [{ date: "2026-01-01", price: 100 }, { date: "2026-01-02", price: 65 }];
  const flag = detectSuspectedSplit(series, new Set());
  assert.equal(flag.flagged, false);
});

test("calculateProduct: TWD ETF with full-year distribution — units ceiling + capital, no float drift", async () => {
  const result = await calculateProduct(baseEtfInput(), "120000", PERIOD, noFx);
  assert.equal(result.status, "calculable");
  // 2.5/股，120000/2.5=48000股，剛好整除
  assert.equal(result.annualDistributionTwdPerUnit, "2.5");
  assert.equal(result.requiredUnits, "48000");
  assert.equal(result.requiredCapitalTwd, "4800000");
  assert.equal(result.priceOrNavLabel, "收盤價");
});

// 2026-11-18（使用者實測回報核實）: 0056/00878/00919逐筆計算依據顯示「NT$29.98999977」
// 這種8位小數的浮點尾數——即時查證過etf_history.close在schema裡是Decimal(24,8)，資料庫裡
// 真的存了這種8位小數的值（上游某個抓價流程本身寫入時就帶了這條尾數），不是查詢層的浮點數
// 轉換誤差。鎖住修正：ETF的priceOrNav顯示字串必須四捨五入到2位小數（台股/台灣掛牌ETF交易所
// 報價精度），但不能動到用同一個未四捨五入的原始價格算出來的requiredCapitalTwd（本金數字
// 已經跟使用者確認過是正確的，不能因為這次的顯示修正而跑掉）。
test("calculateProduct: ETF priceOrNav display rounds to 2dp (exchange quote precision), without changing requiredCapitalTwd", async () => {
  const input = baseEtfInput({ priceOrNav: "29.98999977" });
  const result = await calculateProduct(input, "120000", PERIOD, noFx);
  assert.equal(result.status, "calculable");
  assert.equal(result.priceOrNav, "29.99");
  // 本金仍用原始未四捨五入的29.98999977去算：120000/2.5=48000股 * 29.98999977
  const expectedCapital = new Prisma.Decimal("48000").times("29.98999977").toString();
  assert.equal(result.requiredCapitalTwd, expectedCapital);
});

// FUND 淨值維持「依來源公布的小數位數顯示」，不套用ETF的2位小數四捨五入（這次沒有證據顯示
// 基金淨值有同樣的浮點尾數問題，fund.latestNav是正常Prisma model欄位，不是走有問題的那條
// $queryRaw路徑）。
test("calculateProduct: FUND priceOrNav (NAV) is NOT rounded to 2dp -- keeps source precision as-is", async () => {
  const input = baseEtfInput({ productType: "FUND", priceOrNav: "12.3456" });
  const result = await calculateProduct(input, "120000", PERIOD, noFx);
  assert.equal(result.status, "calculable");
  assert.equal(result.priceOrNav, "12.3456");
  assert.equal(result.priceOrNavLabel, "淨值");
});

test("calculateProduct: ceiling rounds UP, not to nearest, for a non-integer unit count", async () => {
  const input = baseEtfInput({
    distributionEvents: [{ eventId: "e1", exDate: new Date("2026-03-01T00:00:00Z"), paymentDate: null, amount: "1.3", currency: "TWD", source: "TWSE", sourceUrl: null }],
  });
  const result = await calculateProduct(input, "100000", PERIOD, noFx);
  assert.equal(result.status, "calculable");
  // 100000/1.3 = 76923.07... -> ceil -> 76924 (would be 76923 if rounded normally)
  assert.equal(result.requiredUnits, "76924");
});

test("calculateProduct: FUND unit precision ceils to 3 decimals, not an integer", async () => {
  const input = baseEtfInput({
    productType: "FUND",
    distributionEvents: [{ eventId: "e1", exDate: new Date("2026-03-01T00:00:00Z"), paymentDate: null, amount: "0.1", currency: "TWD", source: "SITCA", sourceUrl: null }],
  });
  const result = await calculateProduct(input, "100", PERIOD, noFx);
  assert.equal(result.status, "calculable");
  assert.equal(result.requiredUnitsPrecision, "THREE_DECIMALS");
  assert.equal(result.requiredUnits, "1000"); // 100/0.1 = 1000 exactly
  assert.equal(result.priceOrNavLabel, "淨值");
});

test("calculateProduct: FUND zero-distribution-record + accumulating name -> excluded, not unavailable", async () => {
  const input = baseEtfInput({ productType: "FUND", distributionEvents: [], zeroRecordFundClass: "ACCUMULATING" });
  const result = await calculateProduct(input, "100000", PERIOD, noFx);
  assert.equal(result.status, "excluded");
  assert.equal(result.excludedReasonText, "此級別不配息");
  assert.equal(result.unavailableReason, null);
});

test("calculateProduct: FUND zero-distribution-record + distributing name -> unavailable with fixed reason text", async () => {
  const input = baseEtfInput({ productType: "FUND", distributionEvents: [], zeroRecordFundClass: "DISTRIBUTING" });
  const result = await calculateProduct(input, "100000", PERIOD, noFx);
  assert.equal(result.status, "unavailable");
  assert.equal(result.unavailableReason, "DISTRIBUTING_FUND_NO_RECORDS");
  assert.equal(result.unavailableReasonText, "尚無配息紀錄，暫無法試算");
});

test("calculateProduct: newly listed (<1yr) -> unavailable NEWLY_LISTED_UNDER_ONE_YEAR", async () => {
  const input = baseEtfInput({ inceptionDate: new Date("2026-06-01T00:00:00Z") });
  const result = await calculateProduct(input, "100000", PERIOD, noFx);
  assert.equal(result.unavailableReason, "NEWLY_LISTED_UNDER_ONE_YEAR");
});

test("calculateProduct: no positive distribution in period -> unavailable", async () => {
  const input = baseEtfInput({ distributionEvents: [] });
  const result = await calculateProduct(input, "100000", PERIOD, noFx);
  assert.equal(result.unavailableReason, "NO_POSITIVE_DISTRIBUTION_IN_PERIOD");
});

test("calculateProduct: missing price/NAV -> unavailable MISSING_PRICE_OR_NAV", async () => {
  const input = baseEtfInput({ priceOrNav: null, priceDate: null });
  const result = await calculateProduct(input, "100000", PERIOD, noFx);
  assert.equal(result.unavailableReason, "MISSING_PRICE_OR_NAV");
});

test("calculateProduct: suspected split (big drop, no matching distribution) -> unavailable with fixed verbatim reason text", async () => {
  const input = baseEtfInput({
    priceSeries: [{ date: "2026-02-01", price: 100 }, { date: "2026-02-02", price: 40 }],
  });
  const result = await calculateProduct(input, "100000", PERIOD, noFx);
  assert.equal(result.unavailableReason, "SUSPECTED_SPLIT_OR_UNIT_ADJUSTMENT");
  assert.equal(result.unavailableReasonText, "期間內疑似股票分割或單位調整，暫無法試算");
  assert.equal(result.suspectedSplit.flagged, true);
});

test("calculateProduct: suspected-split drop that coincides with a real ex-date is NOT flagged", async () => {
  const input = baseEtfInput({
    distributionEvents: [{ eventId: "e1", exDate: new Date("2026-02-02T00:00:00Z"), paymentDate: null, amount: "1", currency: "TWD", source: "TWSE", sourceUrl: null }],
    priceSeries: [{ date: "2026-02-01", price: 100 }, { date: "2026-02-02", price: 40 }],
  });
  const result = await calculateProduct(input, "100000", PERIOD, noFx);
  assert.equal(result.status, "calculable");
});

// 2026-11-18：延伸到 FUND —— calculateProduct 的分割啟發式（步驟4）本來就沒有針對
// productType 分支，FUND 的 priceSeries（淨值序列）走同一條程式路徑，這裡補一個明確的
// FUND 案例鎖住這個行為，確認「只覆蓋 ETF」不是目前程式碼的現況。
test("calculateProduct: suspected split also applies to FUND (NAV series, same heuristic)", async () => {
  const input = baseEtfInput({
    productType: "FUND",
    distributionEvents: [{ eventId: "e1", exDate: new Date("2026-03-01T00:00:00Z"), paymentDate: null, amount: "1", currency: "TWD", source: "SITCA", sourceUrl: null }],
    priceSeries: [{ date: "2026-02-01", price: 50 }, { date: "2026-02-02", price: 20 }],
  });
  const result = await calculateProduct(input, "100000", PERIOD, noFx);
  assert.equal(result.unavailableReason, "SUSPECTED_SPLIT_OR_UNIT_ADJUSTMENT");
  assert.equal(result.suspectedSplit.flagged, true);
});

// 2026-11-18（12檔ETF全量觸發案例查證後新增）：槓桿／反向 ETF 的「可靠分類」排除。
test("isReliablyLeveragedOrInverseCategory: matches Trading--Leveraged*/Trading--Inverse* only", () => {
  assert.equal(isReliablyLeveragedOrInverseCategory("Trading--Leveraged Equity"), true);
  assert.equal(isReliablyLeveragedOrInverseCategory("Trading--Inverse Equity"), true);
  assert.equal(isReliablyLeveragedOrInverseCategory("Trading--Leveraged Commodities"), true);
  assert.equal(isReliablyLeveragedOrInverseCategory("Trading--Inverse Debt"), true);
  // 不可靠：Trading--Miscellaneous 混了真槓桿商品（例如 2x XRP ETF）跟非槓桿商品
  // （例如 Roundhill WeeklyPay 系列），不應整批當成槓桿排除。
  assert.equal(isReliablyLeveragedOrInverseCategory("Trading--Miscellaneous"), false);
  assert.equal(isReliablyLeveragedOrInverseCategory("Large Growth"), false);
  assert.equal(isReliablyLeveragedOrInverseCategory(null), false);
});

test("calculateProduct: ETF flagged as reliably leveraged/inverse skips the split heuristic entirely", async () => {
  const input = baseEtfInput({
    isReliablyLeveragedOrInverse: true,
    priceSeries: [{ date: "2026-02-01", price: 100 }, { date: "2026-02-02", price: 20 }], // 單日跌80%
  });
  const result = await calculateProduct(input, "100000", PERIOD, noFx);
  assert.equal(result.status, "calculable");
  assert.equal(result.suspectedSplit.flagged, false);
});

test("calculateProduct: foreign-currency event uses the ex-date FX rate, discloses pair+rate+date", async () => {
  const input = baseEtfInput({
    currency: "USD",
    priceOrNav: "10",
    distributionEvents: [{ eventId: "e1", exDate: new Date("2026-03-01T00:00:00Z"), paymentDate: null, amount: "1", currency: "USD", source: "TEST", sourceUrl: null }],
  });
  const result = await calculateProduct(input, "32000", PERIOD, fixedFx("32"));
  assert.equal(result.status, "calculable");
  assert.equal(result.distributions[0].fx?.pairSymbol, "USDTWD");
  assert.equal(result.distributions[0].fx?.rate, "32");
  assert.equal(result.distributions[0].amountTwd, "32");
  assert.equal(result.priceFx?.rate, "32");
  // 32000 / 32(TWD per unit) = 1000股；本金 1000 * (10美元*32) = 320000
  assert.equal(result.requiredUnits, "1000");
  assert.equal(result.requiredCapitalTwd, "320000");
});

test("calculateProduct: Chinese-name currency on a distribution event gets normalized at calc time", async () => {
  const input = baseEtfInput({
    distributionEvents: [{ eventId: "e1", exDate: new Date("2026-03-01T00:00:00Z"), paymentDate: null, amount: "1", currency: "美元", source: "TEST", sourceUrl: null }],
  });
  const result = await calculateProduct(input, "32000", PERIOD, fixedFx("32"));
  assert.equal(result.distributions[0].currencyIso, "USD");
  assert.equal(result.distributions[0].currencyWasNormalized, true);
  assert.equal(result.distributions[0].originalCurrency, "美元");
});

test("calculateProduct: no reliable FX rate for a needed date -> unavailable, never guesses", async () => {
  const input = baseEtfInput({
    currency: "USD",
    distributionEvents: [{ eventId: "e1", exDate: new Date("2026-03-01T00:00:00Z"), paymentDate: null, amount: "1", currency: "USD", source: "TEST", sourceUrl: null }],
  });
  const result = await calculateProduct(input, "100000", PERIOD, noFx);
  assert.equal(result.unavailableReason, "FX_RATE_UNAVAILABLE");
});

test("portfolio allocation: must sum to exactly 100%, not merely close", () => {
  assert.equal(isAllocationComplete([{ productId: "a", percent: "40" }, { productId: "b", percent: "60" }]), true);
  assert.equal(isAllocationComplete([{ productId: "a", percent: "40" }, { productId: "b", percent: "59.99" }]), false);
  assert.equal(sumAllocationPercent([{ productId: "a", percent: "33.33" }, { productId: "b", percent: "33.33" }, { productId: "c", percent: "33.34" }]).toString(), "100");
});

test("computeAverageAllocation: sums to exactly 100 even with a non-divisible count (remainder absorbed by last product)", () => {
  const allocations = computeAverageAllocation(["a", "b", "c"]);
  assert.equal(sumAllocationPercent(allocations).toString(), "100");
  assert.equal(allocations[0].percent, "33.3333");
  assert.equal(allocations[1].percent, "33.3333");
});

test("calculatePortfolio: incomplete allocation (not 100%) still returns independent per-product results but no monthlyTotals/totalCapitalTwd", async () => {
  const a = baseEtfInput({ productId: "a" });
  const b = baseEtfInput({ productId: "b" });
  const result = await calculatePortfolio([a, b], [{ productId: "a", percent: "40" }, { productId: "b", percent: "50" }], "120000", PERIOD, noFx);
  assert.equal(result.allocationComplete, false);
  assert.equal(result.products.length, 2);
  assert.equal(result.monthlyTotals.length, 0);
  assert.equal(result.totalCapitalTwd, null);
});

test("calculatePortfolio: complete 100% allocation produces monthlyTotals summing to the historical-equivalent total", async () => {
  const a = baseEtfInput({ productId: "a" });
  const b = baseEtfInput({ productId: "b" });
  const result = await calculatePortfolio([a, b], [{ productId: "a", percent: "40" }, { productId: "b", percent: "60" }], "120000", PERIOD, noFx);
  assert.equal(result.allocationComplete, true);
  assert.notEqual(result.totalCapitalTwd, null);
  const monthlySum = result.monthlyTotals.reduce((acc, m) => acc + Number(m.amountTwd), 0);
  const expected = Number(result.calculatedAnnualDistributionTwd);
  assert.ok(Math.abs(monthlySum - expected) < 1e-6, `monthly sum ${monthlySum} should equal calculatedAnnualDistributionTwd ${expected}`);
});

// 2026-11-19（ChatGPT第二次審查item四，使用者核實這次是誤判——截圖上看到的「2026/06出現兩次」
// 其中一個其實是2026/05被看錯，不是真的bug——但使用者仍要求補一個鎖住這個不變量的自動化測試，
// 避免之後真的出現bug卻沒有測試抓到）：觀察期間一定剛好12個不同的「年／月」，不多不少、
// 不重複；沒有任何配息事件的月份amountTwd必須是"0"（前端據此顯示「無除息」，不是省略整列）；
// 同一個月內的多筆除息事件要合併加總成這個月同一個productBreakdown項目，不是各自一列。
test("calculatePortfolio: monthlyTotals always has exactly 12 distinct year-months, zero-filled gaps, and same-month events merged (item 四)", async () => {
  const a = baseEtfInput({
    productId: "a",
    // 同一個月（2026-01）故意放兩筆除息事件，驗證合併加總成一個productBreakdown項目。
    distributionEvents: [
      { eventId: "jan-1", exDate: new Date("2026-01-05T00:00:00Z"), paymentDate: null, amount: "0.5", currency: "TWD", source: "TWSE", sourceUrl: null },
      { eventId: "jan-2", exDate: new Date("2026-01-25T00:00:00Z"), paymentDate: null, amount: "0.5", currency: "TWD", source: "TWSE", sourceUrl: null },
      // 2026-07 完全沒有改動，維持baseEtfInput原本就有的一筆，其他10個月故意留空。
      { eventId: "jul-1", exDate: new Date("2026-07-15T00:00:00Z"), paymentDate: null, amount: "1.25", currency: "TWD", source: "TWSE", sourceUrl: null },
    ],
  });
  const result = await calculatePortfolio([a], [{ productId: "a", percent: "100" }], "120000", PERIOD, noFx);
  assert.equal(result.allocationComplete, true);

  // 剛好12個月，不多不少。
  assert.equal(result.monthlyTotals.length, 12);
  // 每個「年／月」只出現一次（Set去重後長度不變）。
  const yearMonths = result.monthlyTotals.map((m) => m.yearMonth);
  assert.equal(new Set(yearMonths).size, 12, `yearMonths must all be distinct, got: ${yearMonths.join(",")}`);
  // 跟period.ts的listMonthKeysInPeriod完全一致（同一組12個月，不是另外算出來的12個月）。
  assert.deepEqual(yearMonths, listMonthKeysInPeriod(PERIOD));

  // 沒有除息的月份：amountTwd必須是"0"字串（前端formatTwd("0")顯示NT$0、再判斷amountTwd==="0"
  // 顯示「無除息」），不是null、不是省略這個月。
  const feb = result.monthlyTotals.find((m) => m.yearMonth === "2026-02")!;
  assert.equal(feb.amountTwd, "0");
  assert.equal(feb.productBreakdown.length, 0);

  // 2026-01有兩筆事件，但同一個產品在同一個月只能有一個productBreakdown項目（合併加總），
  // 不是兩筆事件各自一條。
  const jan = result.monthlyTotals.find((m) => m.yearMonth === "2026-01")!;
  assert.equal(jan.productBreakdown.length, 1);
  assert.equal(jan.productBreakdown[0].events.length, 2, "both January events must be attributed to the same merged month entry");
  const janUnitAmount = Number(jan.productBreakdown[0].amountTwd);
  const janEventsSum = jan.productBreakdown[0].events.reduce((acc, e) => acc + Number(e.amountTwd), 0);
  assert.ok(Math.abs(janUnitAmount - janEventsSum) < 1e-6, "merged month amount must equal the sum of its individual events");
});

// 2026-11-18（使用者實測回報核實，阻擋上線）：單檔／各檔獨立比較（app/cashflow.tsx的主要
// 結果卡片）完全不帶percent，舊寫法「allocationComplete && percent ? 分攤 : "0"」把這種
// 情況誤判成目標是0，造成本金/股數全部顯示0（展開明細裡的配息事件本身是對的，問題只在
// 目標金額沒有正確傳到試算）。這裡鎖住修正：單一商品、完全沒有percent時，必須用完整目標
// 獨立試算，不是0。
test("calculatePortfolio: single product with NO percent at all uses the FULL goal, not zero (regression for 2026-11-18 blocking bug)", async () => {
  const a = baseEtfInput({ productId: "a" });
  const result = await calculatePortfolio([a], [], "120000", PERIOD, noFx);
  assert.equal(result.products.length, 1);
  const product = result.products[0];
  assert.equal(product.status, "calculable");
  assert.ok(product.requiredUnits !== null && Number(product.requiredUnits) > 0, "requiredUnits must not be 0/null when a real goal was given");
  assert.ok(product.requiredCapitalTwd !== null && Number(product.requiredCapitalTwd) > 0, "requiredCapitalTwd must not be 0/null when a real goal was given");
  assert.ok(product.achievedAnnualDistributionTwd !== null && Number(product.achievedAnnualDistributionTwd) > 0);
});

// 多檔「各檔獨立比較」（同樣沒有percent）每一檔都要各自拿到完整目標，不是互相瓜分。
test("calculatePortfolio: multiple products with NO percent each independently use the FULL goal", async () => {
  const a = baseEtfInput({ productId: "a" });
  const b = baseEtfInput({ productId: "b" });
  const result = await calculatePortfolio([a, b], [], "120000", PERIOD, noFx);
  assert.equal(result.products.length, 2);
  for (const p of result.products) {
    assert.equal(p.status, "calculable");
    assert.ok(Number(p.requiredCapitalTwd) > 0);
  }
  // 兩檔各自獨立用完整12萬目標試算，結果應該相同（同一組baseEtfInput），不是各拿一半。
  assert.equal(result.products[0].requiredCapitalTwd, result.products[1].requiredCapitalTwd);
});

test("decimal precision: many small decimal additions do not accumulate float drift", async () => {
  const monthsInPeriod = [10, 11, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9]; // 2025-11 ~ 2026-10
  const events = monthsInPeriod.map((monthIndex, i) => ({
    eventId: `e${i}`,
    exDate: new Date(Date.UTC(monthIndex >= 10 ? 2025 : 2026, monthIndex, 10)),
    paymentDate: null,
    amount: "0.1",
    currency: "TWD",
    source: "TEST",
    sourceUrl: null,
  }));
  const input = baseEtfInput({ distributionEvents: events });
  const result = await calculateProduct(input, "1", PERIOD, noFx);
  // 0.1 * 12 = 1.2 exactly in decimal arithmetic (would show drift like 1.1999999999999997 with naive float sums)
  assert.equal(result.annualDistributionTwdPerUnit, "1.2");
});

// ======================================================================================
// 9項審查批次 item 一／二（2026-11-19）：觀察期間完整度門檔 + 除息日去重。
// ======================================================================================

// 24個月窗口：2024-11 ~ 2026-10（period = 2025-11-01 ~ 2026-10-31），每月15日各一筆，
// 純粹的月配頻率（gap恆為~30天）。
function monthlyExDatesUtc(startYear: number, startMonthIndex: number, count: number): Date[] {
  const dates: Date[] = [];
  let y = startYear, m = startMonthIndex;
  for (let i = 0; i < count; i++) {
    dates.push(new Date(Date.UTC(y, m, 15)));
    m += 1;
    if (m === 12) { m = 0; y += 1; }
  }
  return dates;
}

const FULL_24M_MONTHLY_EXDATES = monthlyExDatesUtc(2024, 10, 24); // 2024-11-15 ~ 2026-10-15
const IN_PERIOD_MONTHLY_EXDATES = FULL_24M_MONTHLY_EXDATES.slice(12); // 2025-11-15 ~ 2026-10-15 (12筆)

function monthlyDistributionEvents(exDates: Date[]): ProductRawInput["distributionEvents"] {
  return exDates.map((exDate, i) => ({
    eventId: `m${i}`, exDate, paymentDate: null, amount: "1", currency: "TWD", source: "TWSE", sourceUrl: null,
  }));
}

test("completenessCheck: inferDistributionFrequency classifies monthly/quarterly/semi-annual/annual by median gap", () => {
  const monthly = monthlyExDatesUtc(2024, 0, 6);
  assert.equal(inferDistributionFrequency(monthly), "MONTHLY");
  const quarterly = [new Date("2024-01-15"), new Date("2024-04-15"), new Date("2024-07-15"), new Date("2024-10-15")];
  assert.equal(inferDistributionFrequency(quarterly), "QUARTERLY");
  const semiAnnual = [new Date("2024-01-15"), new Date("2024-07-15"), new Date("2025-01-15")];
  assert.equal(inferDistributionFrequency(semiAnnual), "SEMI_ANNUAL");
  const annual = [new Date("2023-01-15"), new Date("2024-01-15"), new Date("2025-01-15")];
  assert.equal(inferDistributionFrequency(annual), "ANNUAL");
  // 2026-11-19 VERIFIED（全367檔TWSE/TPEx ETF全量試跑時發現）：台股常見的「雙月配」
  // （例如00930永豐ESG低碳高息，間隔中位數60天）若沒有獨立分類，會被切進月配桶，
  // 導致期望值12次/年遠高於它真正的6次/年，誤判成「觀察期間除息紀錄不完整」。
  const biMonthly = [new Date("2024-11-26"), new Date("2025-01-22"), new Date("2025-03-20"), new Date("2025-05-27")];
  assert.equal(inferDistributionFrequency(biMonthly), "BI_MONTHLY");
  // 樣本不足（<3筆）無法推算
  assert.equal(inferDistributionFrequency([new Date("2024-01-15"), new Date("2024-02-15")]), null);
});

test("completenessCheck: not applicable when <24mo history is signalled by the caller", () => {
  const result = checkObservationPeriodCompleteness(false, FULL_24M_MONTHLY_EXDATES, 2);
  assert.equal(result.applicable, false);
});

test("calculateProduct: full24mo monthly history + exact matching in-period count (12) -> still calculable", async () => {
  const input = baseEtfInput({
    inceptionDate: new Date("2010-01-01T00:00:00Z"),
    distributionEvents: monthlyDistributionEvents(IN_PERIOD_MONTHLY_EXDATES),
    hasFullTwentyFourMonthHistory: true,
    last24MonthsPositiveExDates: FULL_24M_MONTHLY_EXDATES,
  });
  const result = await calculateProduct(input, "120000", PERIOD, noFx);
  assert.equal(result.status, "calculable");
  // 12筆 * 1元 = 12元/股
  assert.equal(result.annualDistributionTwdPerUnit, "12");
});

test("calculateProduct: full24mo monthly history but in-period count falls well short (6 of 12) -> unavailable with new reason", async () => {
  const shortfallEvents = monthlyDistributionEvents(IN_PERIOD_MONTHLY_EXDATES.filter((_, i) => i % 2 === 0)); // 6筆
  const input = baseEtfInput({
    inceptionDate: new Date("2010-01-01T00:00:00Z"),
    distributionEvents: shortfallEvents,
    hasFullTwentyFourMonthHistory: true,
    last24MonthsPositiveExDates: FULL_24M_MONTHLY_EXDATES,
  });
  const result = await calculateProduct(input, "120000", PERIOD, noFx);
  assert.equal(result.status, "unavailable");
  assert.equal(result.unavailableReason, "OBSERVATION_PERIOD_DISTRIBUTION_INCOMPLETE");
  assert.equal(result.unavailableReasonText, "觀察期間除息紀錄不完整");
});

test("calculateProduct: in-period count only 1 short (11 of 12, within the 1-event tolerance) -> still calculable, not blocked", async () => {
  const almostFullEvents = monthlyDistributionEvents(IN_PERIOD_MONTHLY_EXDATES.slice(1)); // 11筆（少第一筆）
  const input = baseEtfInput({
    inceptionDate: new Date("2010-01-01T00:00:00Z"),
    distributionEvents: almostFullEvents,
    hasFullTwentyFourMonthHistory: true,
    last24MonthsPositiveExDates: FULL_24M_MONTHLY_EXDATES,
  });
  const result = await calculateProduct(input, "120000", PERIOD, noFx);
  assert.equal(result.status, "calculable");
});

// <24個月歷史：不發明新規則，交給既有的新上市規則。這裡成立日滿12個月觀察期間（不會被
// NEWLY_LISTED_UNDER_ONE_YEAR擋）、但不滿24個月（hasFullTwentyFourMonthHistory=false），
// 應該直接走一般流程，不套用新的完整度門檔。
test("calculateProduct: <24mo history (but >=12mo, passes existing newly-listed check) -> new gate does NOT apply, still calculable", async () => {
  const input = baseEtfInput({
    inceptionDate: new Date("2025-06-01T00:00:00Z"), // 滿12個月觀察期間，但不滿24個月歷史
    hasFullTwentyFourMonthHistory: false,
    last24MonthsPositiveExDates: [],
  });
  const result = await calculateProduct(input, "120000", PERIOD, noFx);
  assert.equal(result.status, "calculable");
});

test("dedup.ts: dedupeByExDate collapses same-ex-date events, preferring SOURCE_VERIFIED over SOURCE_PARSED", () => {
  const events = [
    { eventId: "a", exDate: new Date("2026-01-15"), source: "YAHOO_CHART", verificationStatus: "SOURCE_PARSED" },
    { eventId: "b", exDate: new Date("2026-01-15"), source: "ISHARES_OFFICIAL_PRODUCT_DISTRIBUTIONS", verificationStatus: "SOURCE_VERIFIED" },
  ];
  const result = dedupeByExDate(events);
  assert.equal(result.length, 1);
  assert.equal(result[0].eventId, "b");
});

test("dedup.ts: without verificationStatus, YAHOO_CHART loses to any other source (tie-break rule 2)", () => {
  const events = [
    { eventId: "a", exDate: new Date("2026-01-15"), source: "YAHOO_CHART" },
    { eventId: "b", exDate: new Date("2026-01-15"), source: "TWSE_EX_DIVIDEND_NOTICE" },
  ];
  const result = dedupeByExDate(events);
  assert.equal(result[0].eventId, "b");
});

test("dedup.ts: fully tied (same source, no verificationStatus) falls back to eventId order deterministically", () => {
  const events = [
    { eventId: "z", exDate: new Date("2026-01-15"), source: "TEST" },
    { eventId: "a", exDate: new Date("2026-01-15"), source: "TEST" },
  ];
  assert.equal(dedupeByExDate(events)[0].eventId, "a");
});

test("dedup.ts: resolveDistributionEventsByExDate merges rounding-consistent duplicates, keeping the more precise amount", () => {
  const events = [
    { eventId: "official", exDate: new Date("2026-01-15"), source: "ISHARES_OFFICIAL_PRODUCT_DISTRIBUTIONS", verificationStatus: "SOURCE_VERIFIED", amount: "0.172388", currency: "USD" },
    { eventId: "yahoo", exDate: new Date("2026-01-15"), source: "YAHOO_CHART", verificationStatus: "SOURCE_PARSED", amount: "0.172", currency: "USD" },
  ];
  const { resolved, conflicts } = resolveDistributionEventsByExDate(events);
  assert.equal(conflicts.length, 0);
  assert.equal(resolved.length, 1);
  assert.equal(resolved[0].eventId, "official");
  assert.equal(resolved[0].amount, "0.172388");
});

test("dedup.ts: resolveDistributionEventsByExDate flags a real conflict when amounts still disagree after rounding to the coarser precision", () => {
  const events = [
    { eventId: "official", exDate: new Date("2026-01-15"), source: "ISHARES_OFFICIAL_PRODUCT_DISTRIBUTIONS", verificationStatus: "SOURCE_VERIFIED", amount: "0.25634", currency: "USD" },
    { eventId: "yahoo", exDate: new Date("2026-01-15"), source: "YAHOO_CHART", verificationStatus: "SOURCE_PARSED", amount: "0.513", currency: "USD" },
  ];
  const { resolved, conflicts } = resolveDistributionEventsByExDate(events);
  assert.equal(resolved.length, 0);
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0].events.length, 2);
});

test("dedup.ts: resolveDistributionEventsByExDate treats a currency mismatch as a conflict without ever comparing amounts", () => {
  const events = [
    { eventId: "a", exDate: new Date("2026-01-15"), source: "A", amount: "1.25", currency: "USD" },
    { eventId: "b", exDate: new Date("2026-01-15"), source: "B", amount: "1.25", currency: "TWD" },
  ];
  const { resolved, conflicts } = resolveDistributionEventsByExDate(events);
  assert.equal(resolved.length, 0);
  assert.equal(conflicts.length, 1);
});

test("dedup.ts: resolveDistributionEventsByExDate does not use a percentage threshold -- a tiny-amount mismatch that fails rounding-equality is still a conflict", () => {
  // 0.02四捨五入到0位小數是0（0.02的小數位數比較後，較粗那筆是0位小數的"0"？這裡故意測試
  // 「不是按百分比判斷接近」：0.019 跟 0.021 四捨五入到2位小數分別是0.02跟0.02——會合併；
  // 但0.019跟0.03四捨五入到2位小數是0.02跟0.03，不相等——即使百分比看起來都是「小金額」，
  // 一律照四捨五入規則判斷，不是看差異百分比。
  const merges = resolveDistributionEventsByExDate([
    { eventId: "a", exDate: new Date("2026-01-15"), source: "A", amount: "0.019", currency: "USD" },
    { eventId: "b", exDate: new Date("2026-01-15"), source: "B", amount: "0.02", currency: "USD" },
  ]);
  assert.equal(merges.conflicts.length, 0, "0.019 rounds to 0.02 at the coarser 2dp precision -> merge");

  const conflicts = resolveDistributionEventsByExDate([
    { eventId: "a", exDate: new Date("2026-01-15"), source: "A", amount: "0.019", currency: "USD" },
    { eventId: "b", exDate: new Date("2026-01-15"), source: "B", amount: "0.03", currency: "USD" },
  ]);
  assert.equal(conflicts.resolved.length, 0, "0.019 does not round to 0.03 at 2dp -> real conflict, even though both are tiny amounts");
  assert.equal(conflicts.conflicts.length, 1);
});

// 2026-11-19（使用者核准定案更新去重規則後，這個測試改用跟正式資料庫觀察到的真實模式一致的
// 資料排列：官方來源小數位數較多（較精確），YAHOO_CHART較少位數（四捨五入過）——這是1,142組
// 真實重複裡99.7%的樣貌。四捨五入到較粗那筆的小數位數後兩者相等，視為同一筆真實配息，合併
// 採用較精確（小數位數較多）的那個數字，不是看verificationStatus。
test("calculateProduct: duplicate ex-date distribution events (rounding-consistent) are merged BEFORE the annual total is summed, keeping the more-precise amount", async () => {
  const input = baseEtfInput({
    distributionEvents: [
      // 官方來源，小數7位，較精確。
      { eventId: "e1-official", exDate: new Date("2026-01-15T00:00:00Z"), paymentDate: null, amount: "1.2501234", currency: "TWD", source: "TWSE_EX_DIVIDEND_NOTICE", sourceUrl: null, verificationStatus: "SOURCE_VERIFIED" },
      // YAHOO_CHART解析來源，只有小數2位，四捨五入後跟官方數字一致（1.2501234四捨五入到2位=1.25）。
      { eventId: "e1-yahoo", exDate: new Date("2026-01-15T00:00:00Z"), paymentDate: null, amount: "1.25", currency: "TWD", source: "YAHOO_CHART", sourceUrl: null, verificationStatus: "SOURCE_PARSED" },
      { eventId: "e2", exDate: new Date("2026-07-15T00:00:00Z"), paymentDate: null, amount: "1.25", currency: "TWD", source: "TWSE", sourceUrl: null },
    ],
  });
  const result = await calculateProduct(input, "120000", PERIOD, noFx);
  assert.equal(result.status, "calculable");
  assert.equal(result.distributions.length, 2); // 不是3——1月的兩筆合併成1筆
  // 1.2501234 + 1.25 = 2.5001234，不是三筆都算（那會是3.7501234）、也不是四捨五入成2.5
  // （那會丟失官方來源的精確度）。
  assert.equal(result.annualDistributionTwdPerUnit, "2.5001234");
  // 保留的是較精確（小數位數較多）的官方來源那一筆，不是YAHOO_CHART。
  const janEvent = result.distributions.find((d) => d.exDate === "2026-01-15");
  assert.equal(janEvent?.eventId, "e1-official");
  assert.equal(janEvent?.amountPerUnit, "1.2501234");
});

// 2026-11-19（使用者核准定案）：幣別相同、金額不同，且四捨五入到較粗小數位數後仍不相等——
// 真正的來源衝突，不可以自己挑一筆用，整個商品直接判定「無法試算」，原因是逐字固定文案
// 「同一除息日的配息資料來源不一致，暫無法試算」，不是NO_POSITIVE_DISTRIBUTION_IN_PERIOD
// 或其他原因。
test("calculateProduct: duplicate ex-date events that still disagree after rounding -> unavailable DISTRIBUTION_SOURCE_CONFLICT", async () => {
  const input = baseEtfInput({
    distributionEvents: [
      // 0.25634 四捨五入到3位是0.256，跟0.513四捨五入到3位(0.513)不相等——真衝突，不是精度問題。
      { eventId: "e1-official", exDate: new Date("2026-01-15T00:00:00Z"), paymentDate: null, amount: "0.25634", currency: "USD", source: "ISHARES_OFFICIAL_PRODUCT_DISTRIBUTIONS", sourceUrl: null, verificationStatus: "SOURCE_VERIFIED" },
      { eventId: "e1-yahoo", exDate: new Date("2026-01-15T00:00:00Z"), paymentDate: null, amount: "0.513", currency: "USD", source: "YAHOO_CHART", sourceUrl: null, verificationStatus: "SOURCE_PARSED" },
    ],
  });
  const result = await calculateProduct(input, "120000", PERIOD, noFx);
  assert.equal(result.status, "unavailable");
  assert.equal(result.unavailableReason, "DISTRIBUTION_SOURCE_CONFLICT");
  assert.equal(result.unavailableReasonText, "同一除息日的配息資料來源不一致，暫無法試算");
  assert.equal(result.requiredCapitalTwd, null);
  assert.equal(result.requiredUnits, null);
});

// 幣別本身就不同（不可能是同一筆配息的不同精度記法）——直接判定衝突，不嘗試用金額四捨五入比較。
test("calculateProduct: duplicate ex-date events with different currencies -> unavailable DISTRIBUTION_SOURCE_CONFLICT (never compared by amount)", async () => {
  const input = baseEtfInput({
    distributionEvents: [
      { eventId: "e1-a", exDate: new Date("2026-01-15T00:00:00Z"), paymentDate: null, amount: "1.25", currency: "USD", source: "A", sourceUrl: null },
      { eventId: "e1-b", exDate: new Date("2026-01-15T00:00:00Z"), paymentDate: null, amount: "1.25", currency: "TWD", source: "B", sourceUrl: null },
    ],
  });
  const result = await calculateProduct(input, "120000", PERIOD, noFx);
  assert.equal(result.status, "unavailable");
  assert.equal(result.unavailableReason, "DISTRIBUTION_SOURCE_CONFLICT");
});

await Promise.all(pending);
