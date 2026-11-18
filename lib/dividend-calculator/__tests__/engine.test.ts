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

await Promise.all(pending);
