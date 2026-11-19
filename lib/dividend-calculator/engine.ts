// 配息試算 2.0 — 核心計算引擎（純邏輯層，不直接觸碰 Prisma，方便單元測試）。
//
// 所有金額計算一律用 Prisma.Decimal（decimal.js）做十進位運算，不使用一般浮點數直接累加
// （設計文件「六、數字格式規則」明文要求）。本程式計算出的數字（換算TWD、所需股數/單位數、
// 參考本金等）在回應裡都會對應到一個明確欄位，呼叫端渲染時請標示「本程式計算」；忠實保留
// 來源原文精度的欄位（amountPerUnit、priceOrNav 原始字串）不在這裡做任何四捨五入。
import { Prisma } from "@prisma/client";
import { normalizeCurrencyToIso } from "./currencyNormalization.ts";
import { detectSuspectedSplit, isReliablyLeveragedOrInverseCategory, type PricePoint } from "./splitHeuristic.ts";
import { dedupeByExDate, resolveDistributionEventsByExDate } from "./dedup.ts";
import { checkObservationPeriodCompleteness } from "./completenessCheck.ts";
import type { ObservationPeriod } from "./period.ts";
import {
  ACCUMULATING_FUND_TEXT,
  UNAVAILABLE_REASON_TEXT,
  type AllocationInput,
  type DistributionEventDetail,
  type FxConversionDetail,
  type MonthlyTotal,
  type PortfolioCalculationResult,
  type ProductCalculationResult,
  type ProductType,
  type UnavailableReason,
} from "./types.ts";

export type FxRateLookup = { rate: string; pairSymbol: string; rateDate: string };
export type FxRateProvider = (currencyIso: string, date: Date) => Promise<FxRateLookup | null>;

export type RawDistributionEvent = {
  eventId: string;
  exDate: Date;
  paymentDate: Date | null;
  amount: Prisma.Decimal | string | number;
  currency: string;
  source: string;
  sourceUrl: string | null;
  // 2026-11-19（9項審查批次 item 二，去重用）：同一真實配息被多個資料來源各寫入一筆時的
  // 品質/驗證狀態依據。ETF 的 etf_distribution_events 有這個欄位；FUND 的
  // fund_distribution_observations 沒有，一律是 undefined（dedup.ts 的 tie-break 規則2/3
  // 會接手處理）。
  verificationStatus?: string | null;
};

export type ProductRawInput = {
  productId: string;
  productType: ProductType;
  name: string;
  currency: string; // 商品本身計價幣別（ETF/Fund currency 欄位）
  priceOrNav: Prisma.Decimal | string | number | null;
  priceDate: Date | null;
  priceSource: string | null;
  inceptionDate: Date | null;
  // 已經過「期間內、正的現金配息、去重」篩選的配息事件（dedupe 由呼叫端依
  // productId+shareClassId+exDate+source+sourceRecordId 的唯一鍵處理，確保重跑不會重複計算）。
  distributionEvents: RawDistributionEvent[];
  priceSeries: PricePoint[]; // 觀察期間內的每日價格/淨值序列，用於分割偵測
  // 僅 FUND 且 distributionEvents.length === 0 時才需要：由呼叫端依
  // classification.ts 的 resolveDistributionClassForZeroRecordFund() 預先判斷。
  zeroRecordFundClass?: "ACCUMULATING" | "DISTRIBUTING";
  // 2026-11-18（12檔ETF全量觸發案例查證後新增）：僅 ETF 適用。由呼叫端依 etfs.category 欄位
  // 用 splitHeuristic.ts 的 isReliablyLeveragedOrInverseCategory() 預先判斷是否為結構化分類
  // 下可靠的槓桿／反向商品；槓桿／反向商品的單日大幅波動是設計使然，不應被誤判為分割。
  // 不是所有槓桿／反向商品都能被這個欄位辨識出來（見 splitHeuristic.ts 的註解），這種情況下
  // 仍會維持原本的分割啟發式判斷。
  isReliablyLeveragedOrInverse?: boolean;
  // 2026-11-19（9項審查批次 item 一，觀察期間完整度門檔用）：是否有滿24個月的歷史可以推算
  // 配息頻率（inceptionDate 早於「觀察期間結束日 - 24個月」）。由呼叫端依商品成立日判斷；
  // false 時這個門檔不適用，見 completenessCheck.ts 說明。
  hasFullTwentyFourMonthHistory?: boolean;
  // 24個月窗口（period.end 往前24個月）內、正值配息的除息日（未去重，calculateProduct 內部
  // 會用 dedup.ts 的 dedupeByExDate 去重後再拿去推算頻率）。只有 hasFullTwentyFourMonthHistory
  // 為 true 時才需要提供。
  last24MonthsPositiveExDates?: Date[];
};

function toDecimal(v: Prisma.Decimal | string | number): Prisma.Decimal {
  return v instanceof Prisma.Decimal ? v : new Prisma.Decimal(v);
}

function isoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

function ceilToPrecision(value: Prisma.Decimal, decimals: number): Prisma.Decimal {
  const factor = new Prisma.Decimal(10).pow(decimals);
  return value.times(factor).ceil().dividedBy(factor);
}

async function convertToTwd(
  amount: Prisma.Decimal,
  currencyIso: string,
  date: Date,
  rateProvider: FxRateProvider,
): Promise<{ amountTwd: Prisma.Decimal; fx: FxConversionDetail | null } | null> {
  if (currencyIso === "TWD") {
    return { amountTwd: amount, fx: null };
  }
  const lookup = await rateProvider(currencyIso, date);
  if (!lookup) return null;
  const rate = new Prisma.Decimal(lookup.rate);
  return {
    amountTwd: amount.times(rate),
    fx: { pairSymbol: lookup.pairSymbol, rate: lookup.rate, rateDate: lookup.rateDate, source: "fx_candles" },
  };
}

function unavailableResult(
  base: Pick<ProductCalculationResult, "productId" | "productType" | "name" | "currency" | "periodStart" | "periodEnd" | "goalTwd">,
  reason: UnavailableReason,
): ProductCalculationResult {
  return {
    ...base,
    status: "unavailable",
    unavailableReason: reason,
    unavailableReasonText: UNAVAILABLE_REASON_TEXT[reason],
    excludedReasonText: null,
    priceOrNav: null,
    priceOrNavLabel: null,
    priceDate: null,
    priceSource: null,
    priceFx: null,
    distributions: [],
    annualDistributionTwdPerUnit: null,
    requiredUnits: null,
    requiredUnitsPrecision: base.productType === "ETF" ? "INTEGER" : "THREE_DECIMALS",
    requiredCapitalTwd: null,
    achievedAnnualDistributionTwd: null,
    suspectedSplit: { flagged: false, asOfDate: null, note: "" },
  };
}

export async function calculateProduct(
  input: ProductRawInput,
  goalTwd: string,
  period: ObservationPeriod,
  rateProvider: FxRateProvider,
): Promise<ProductCalculationResult> {
  const base = {
    productId: input.productId,
    productType: input.productType,
    name: input.name,
    currency: input.currency,
    periodStart: period.startIso,
    periodEnd: period.endIso,
    goalTwd,
  };

  // 1) FUND 零配息紀錄：先判斷累積／配息型。
  if (input.productType === "FUND" && input.distributionEvents.length === 0 && input.zeroRecordFundClass) {
    if (input.zeroRecordFundClass === "ACCUMULATING") {
      return {
        ...unavailableResult(base, "DISTRIBUTING_FUND_NO_RECORDS"),
        status: "excluded",
        unavailableReason: null,
        unavailableReasonText: null,
        excludedReasonText: ACCUMULATING_FUND_TEXT,
      };
    }
    return unavailableResult(base, "DISTRIBUTING_FUND_NO_RECORDS");
  }

  // 2) 新上市未滿觀察期間一年。
  if (input.inceptionDate && input.inceptionDate.getTime() > period.start.getTime()) {
    return unavailableResult(base, "NEWLY_LISTED_UNDER_ONE_YEAR");
  }

  // 3) 期間內沒有正的現金配息紀錄。
  // 2026-11-19（9項審查批次 item 二，使用者核准定案更新）：先依「除息日」判斷同一筆真實配息
  // 的重複紀錄能不能合併（見 dedup.ts 的 resolveDistributionEventsByExDate）——能合併的，
  // 避免在下面annualDistributionTwdPerUnit累加時被重複計入兩次；四捨五入後仍不一致的（真正
  // 來源衝突），不可以自己挑一筆用，整個商品直接判定「無法試算」。
  const { resolved: dedupedEvents, conflicts } = resolveDistributionEventsByExDate(input.distributionEvents);
  if (conflicts.length > 0) {
    return unavailableResult(base, "DISTRIBUTION_SOURCE_CONFLICT");
  }
  const positiveEvents = dedupedEvents.filter((e) => toDecimal(e.amount).greaterThan(0));
  if (positiveEvents.length === 0) {
    return unavailableResult(base, "NO_POSITIVE_DISTRIBUTION_IN_PERIOD");
  }

  // 3.5) 觀察期間除息紀錄完整度門檔（9項審查批次 item 一）：用商品自己過去24個月的除息間隔
  // 推算配息頻率，檢查觀察期間內的實際配息次數是否符合這個頻率的期望值（容忍1次邊界效應）。
  // 這只是「可不可以試算」的門檔，不會對數字做任何年化/外推修正——見 completenessCheck.ts。
  const dedupedLast24MonthsExDates = input.last24MonthsPositiveExDates
    ? dedupeByExDate(
        input.last24MonthsPositiveExDates.map((d, i) => ({ eventId: `prior-${i}`, exDate: d, source: "PRIOR" })),
      ).map((e) => e.exDate).sort((a, b) => a.getTime() - b.getTime())
    : [];
  const completeness = checkObservationPeriodCompleteness(
    input.hasFullTwentyFourMonthHistory ?? false,
    dedupedLast24MonthsExDates,
    positiveEvents.length,
  );
  if (completeness.applicable && !completeness.pass) {
    return unavailableResult(base, "OBSERVATION_PERIOD_DISTRIBUTION_INCOMPLETE");
  }

  // 4) 分割/單位調整啟發式（疑似，不是確認事實）。已知可靠分類為槓桿／反向商品的 ETF 跳過
  // 這項檢查 —— 單日 >40% 波動是該類商品每日目標倍數設計下的正常表現，不是分割訊號。
  const exDateSet = new Set(positiveEvents.map((e) => isoDate(e.exDate)));
  const splitFlag = input.isReliablyLeveragedOrInverse
    ? { flagged: false as const, asOfDate: null, priorPrice: null, flaggedPrice: null, dropRatio: null }
    : detectSuspectedSplit(input.priceSeries, exDateSet);
  if (splitFlag.flagged) {
    const result = unavailableResult(base, "SUSPECTED_SPLIT_OR_UNIT_ADJUSTMENT");
    result.suspectedSplit = {
      flagged: true,
      asOfDate: splitFlag.asOfDate,
      note: UNAVAILABLE_REASON_TEXT.SUSPECTED_SPLIT_OR_UNIT_ADJUSTMENT,
    };
    return result;
  }

  // 5) 缺最新價格/淨值。
  if (input.priceOrNav == null || input.priceDate == null) {
    return unavailableResult(base, "MISSING_PRICE_OR_NAV");
  }
  const priceOrNav = toDecimal(input.priceOrNav);

  // 6) 逐筆配息換算 TWD（觀察期間內已除息的現金配息用「除息日」當天匯率 — override B/F）。
  // 2026-11-19（9項審查批次 item 五）：使用者指定把「歷史配息」這個說法改成「觀察期間內
  // 已除息的現金配息」，避免「歷史」給人「任意時間回溯」的錯覺——這裡找過整個 backend
  // 沒有任何 user-facing 欄位字面文字是「歷史配息」（之前只出現在這兩行程式註解裡，
  // 不會渲染給使用者看），這裡連同註解文字一起改掉，避免之後維護者照抄舊字樣。
  const distributions: DistributionEventDetail[] = [];
  let annualDistributionTwdPerUnit = new Prisma.Decimal(0);
  for (const event of positiveEvents) {
    const norm = normalizeCurrencyToIso(event.currency);
    if (!norm.currencyIso) {
      return unavailableResult(base, "CURRENCY_INCONSISTENT");
    }
    const amount = toDecimal(event.amount);
    const converted = await convertToTwd(amount, norm.currencyIso, event.exDate, rateProvider);
    if (!converted) {
      return unavailableResult(base, "FX_RATE_UNAVAILABLE");
    }
    annualDistributionTwdPerUnit = annualDistributionTwdPerUnit.plus(converted.amountTwd);
    distributions.push({
      eventId: event.eventId,
      exDate: isoDate(event.exDate),
      paymentDate: event.paymentDate ? isoDate(event.paymentDate) : null,
      amountPerUnit: amount.toString(),
      originalCurrency: event.currency,
      currencyIso: norm.currencyIso,
      currencyWasNormalized: norm.wasNormalized,
      source: event.source,
      sourceUrl: event.sourceUrl,
      fx: converted.fx,
      amountTwd: converted.amountTwd.toString(),
    });
  }

  if (annualDistributionTwdPerUnit.lessThanOrEqualTo(0)) {
    return unavailableResult(base, "NO_POSITIVE_DISTRIBUTION_IN_PERIOD");
  }

  // 7) 參考本金換算用的匯率（價格/淨值基準日，不是除息日）。
  const priceNorm = normalizeCurrencyToIso(input.currency);
  if (!priceNorm.currencyIso) {
    return unavailableResult(base, "CURRENCY_INCONSISTENT");
  }
  const priceConverted = await convertToTwd(priceOrNav, priceNorm.currencyIso, input.priceDate, rateProvider);
  if (!priceConverted) {
    return unavailableResult(base, "FX_RATE_UNAVAILABLE");
  }

  // 8) 股數/單位數向上取整 + 參考本金。
  const goal = new Prisma.Decimal(goalTwd);
  const precision: "INTEGER" | "THREE_DECIMALS" = input.productType === "ETF" ? "INTEGER" : "THREE_DECIMALS";
  const rawUnits = goal.dividedBy(annualDistributionTwdPerUnit);
  const requiredUnits = precision === "INTEGER" ? rawUnits.ceil() : ceilToPrecision(rawUnits, 3);
  const requiredCapitalTwd = requiredUnits.times(priceConverted.amountTwd);
  const achievedAnnualDistributionTwd = requiredUnits.times(annualDistributionTwdPerUnit);

  // 2026-11-18（使用者實測回報核實，跟上一輪「$queryRaw浮點誤差」是不同根因）：0056/00878/00919
  // 顯示的「NT$29.98999977」不是查詢層的浮點數轉換問題——即時查證過，etf_history.close這欄
  // 在schema裡就是Decimal(24,8)，資料庫裡真的存了49.47999954這種8位小數的值（上游某個抓價
  // 流程本身寫入時就帶了這條尾數），不是Prisma/pg driver轉成JS浮點數才跑出來的誤差，上一輪
  // 的::text cast沒有解決問題（本來就沒什麼可修的，查詢層拿到的字串本身就是這個值）。這裡才是
  // 使用者這輪的新指示：台股／台灣掛牌ETF一律以交易所報價精度（2位小數）顯示——只調整「顯示用」
  // 的priceOrNav字串，用Decimal.toDecimalPlaces()正確四捨五入（不經過浮點數），不影響上面已經
  // 算好的requiredCapitalTwd（本金計算用的是priceConverted.amountTwd，在這裡被重新賦值之前就已
  // 經算完，維持原始精度，跟使用者確認過的正確本金數字一致）。基金淨值維持「依來源公布的小數
  // 位數顯示」，這次沒有證據顯示基金淨值有同樣問題（fund.latestNav是正常Prisma model欄位，不是
  // 走這條有問題的$queryRaw路徑），故不動。
  const priceOrNavDisplay = input.productType === "ETF" ? priceOrNav.toDecimalPlaces(2).toString() : priceOrNav.toString();

  return {
    ...base,
    status: "calculable",
    unavailableReason: null,
    unavailableReasonText: null,
    excludedReasonText: null,
    priceOrNav: priceOrNavDisplay,
    priceOrNavLabel: input.productType === "ETF" ? "收盤價" : "淨值",
    priceDate: isoDate(input.priceDate),
    priceSource: input.priceSource,
    priceFx: priceConverted.fx,
    distributions,
    annualDistributionTwdPerUnit: annualDistributionTwdPerUnit.toString(),
    requiredUnits: requiredUnits.toString(),
    requiredUnitsPrecision: precision,
    requiredCapitalTwd: requiredCapitalTwd.toString(),
    achievedAnnualDistributionTwd: achievedAnnualDistributionTwd.toString(),
    suspectedSplit: { flagged: false, asOfDate: null, note: "" },
  };
}

// 「平均分擔」只能由使用者主動呼叫這個 helper 產生初始比例，絕不自動套用
// （設計文件畫面6互動細節 + 驗收測試）。
export function computeAverageAllocation(productIds: readonly string[]): AllocationInput[] {
  if (productIds.length === 0) return [];
  const even = new Prisma.Decimal(100).dividedBy(productIds.length);
  // 均分可能有除不盡的餘數，全部加到最後一檔，確保總和精確等於100（不是「接近100」）。
  const rounded = even.toDecimalPlaces(4, Prisma.Decimal.ROUND_DOWN);
  const allocations = productIds.map((productId) => ({ productId, percent: rounded.toString() }));
  const assigned = rounded.times(productIds.length);
  const remainder = new Prisma.Decimal(100).minus(assigned);
  if (!remainder.isZero()) {
    const last = allocations[allocations.length - 1];
    last.percent = new Prisma.Decimal(last.percent).plus(remainder).toString();
  }
  return allocations;
}

export function sumAllocationPercent(allocations: readonly AllocationInput[]): Prisma.Decimal {
  return allocations.reduce((acc, a) => acc.plus(new Prisma.Decimal(a.percent)), new Prisma.Decimal(0));
}

export function isAllocationComplete(allocations: readonly AllocationInput[]): boolean {
  return sumAllocationPercent(allocations).equals(100);
}

function monthKeyFromIso(iso: string): string {
  const [y, m] = iso.split("-");
  return `${y}-${m}`;
}

export function buildMonthlyTotals(
  period: ObservationPeriod,
  productResults: readonly ProductCalculationResult[],
  requiredUnitsByProduct: ReadonlyMap<string, Prisma.Decimal>,
): MonthlyTotal[] {
  const keys: string[] = [];
  {
    let y = period.start.getUTCFullYear();
    let m = period.start.getUTCMonth();
    for (let i = 0; i < 12; i++) {
      keys.push(`${y}-${String(m + 1).padStart(2, "0")}`);
      m += 1;
      if (m === 12) { m = 0; y += 1; }
    }
  }
  const byMonth = new Map<string, MonthlyTotal>(
    keys.map((k) => [k, { yearMonth: k, amountTwd: "0", productBreakdown: [] }]),
  );
  for (const product of productResults) {
    if (product.status !== "calculable") continue;
    const units = requiredUnitsByProduct.get(product.productId);
    if (!units) continue;
    const perMonth = new Map<string, { amount: Prisma.Decimal; events: Array<{ eventId: string; exDate: string; amountTwd: string }> }>();
    for (const ev of product.distributions) {
      if (!ev.exDate || ev.amountTwd == null) continue;
      const key = monthKeyFromIso(ev.exDate);
      if (!byMonth.has(key)) continue; // 不在觀察期間內（理論上不會發生，distributions已篩過期間）
      const perUnitTwd = new Prisma.Decimal(ev.amountTwd);
      const eventAmountTwd = perUnitTwd.times(units);
      const entry = perMonth.get(key) ?? { amount: new Prisma.Decimal(0), events: [] };
      entry.amount = entry.amount.plus(eventAmountTwd);
      entry.events.push({ eventId: ev.eventId, exDate: ev.exDate, amountTwd: eventAmountTwd.toString() });
      perMonth.set(key, entry);
    }
    for (const [key, entry] of perMonth) {
      const month = byMonth.get(key)!;
      month.productBreakdown.push({ productId: product.productId, amountTwd: entry.amount.toString(), events: entry.events });
      month.amountTwd = new Prisma.Decimal(month.amountTwd).plus(entry.amount).toString();
    }
  }
  return keys.map((k) => byMonth.get(k)!);
}

export async function calculatePortfolio(
  rawInputs: readonly ProductRawInput[],
  allocations: readonly AllocationInput[],
  goalTwd: string,
  period: ObservationPeriod,
  rateProvider: FxRateProvider,
): Promise<PortfolioCalculationResult> {
  const allocationSumPercent = sumAllocationPercent(allocations);
  const allocationComplete = allocationSumPercent.equals(100);
  const allocByProduct = new Map(allocations.map((a) => [a.productId, a.percent]));

  const products: ProductCalculationResult[] = [];
  const requiredUnitsByProduct = new Map<string, Prisma.Decimal>();
  const goal = new Prisma.Decimal(goalTwd);

  for (const raw of rawInputs) {
    const percent = allocByProduct.get(raw.productId);
    // 2026-11-18（使用者實測回報核實）: 單檔／各檔獨立比較模式（畫面4/5）完全沒有送percent，
    // 原本寫法「allocationComplete && percent ? 分攤 : "0"」把「沒有設定分攤比例」跟「這檔
    // 目標是0」搞混——沒有percent時應該是每一檔各自獨立達成同一個完整年度目標（設計文件：
    // 「每一檔各自獨立達成同一個年度目標」），不是0。只有在「比例合計剛好100%」的真正組合
    // 模式下，才把目標拆成各檔分攤後的金額；其餘情況（單檔、比例尚未填滿、無法試算商品）
    // 都用完整目標各自獨立試算。
    const productGoal = allocationComplete && percent
      ? goal.times(new Prisma.Decimal(percent)).dividedBy(100).toString()
      : goal.toString();
    const result = await calculateProduct(raw, productGoal, period, rateProvider);
    products.push(result);
    if (result.status === "calculable" && result.requiredUnits) {
      requiredUnitsByProduct.set(raw.productId, new Prisma.Decimal(result.requiredUnits));
    }
  }

  const monthlyTotals = allocationComplete ? buildMonthlyTotals(period, products, requiredUnitsByProduct) : [];

  const calculableProducts = products.filter((p) => p.status === "calculable");
  const totalCapitalTwd = allocationComplete && calculableProducts.length === products.filter((p) => p.status !== "excluded").length
    ? calculableProducts.reduce((acc, p) => acc.plus(new Prisma.Decimal(p.requiredCapitalTwd ?? "0")), new Prisma.Decimal(0)).toString()
    : null;
  const calculatedAnnualDistributionTwd = totalCapitalTwd !== null
    ? calculableProducts.reduce((acc, p) => acc.plus(new Prisma.Decimal(p.achievedAnnualDistributionTwd ?? "0")), new Prisma.Decimal(0)).toString()
    : null;

  return {
    goalTwd,
    periodStart: period.startIso,
    periodEnd: period.endIso,
    products,
    allocations: [...allocations],
    allocationSumPercent: allocationSumPercent.toString(),
    allocationComplete,
    monthlyTotals,
    totalCapitalTwd,
    calculatedAnnualDistributionTwd,
    calculatedAt: new Date().toISOString(),
  };
}
