// 配息試算 2.0 — 資料存取層：把 Prisma 查詢結果組成 engine.ts 需要的 ProductRawInput。
// 這一層只負責「唯讀 SELECT」，刻意不做任何批次 UPDATE/DDL（遵守全域安全規則）。
import { Prisma } from "@prisma/client";
import { prisma } from "../prisma.ts";
import { getHistoricalTwdRate } from "./fxLookup.ts";
import { resolveDistributionClassForZeroRecordFund } from "./classification.ts";
import type { ObservationPeriod } from "./period.ts";
import type { ProductRawInput, RawDistributionEvent } from "./engine.ts";
import type { PricePoint } from "./splitHeuristic.ts";
import { isReliablyLeveragedOrInverseCategory } from "./splitHeuristic.ts";
import { getNavDisclosureOverrides, resolveNavDisclosed } from "../data-platform/web/navDisclosure.ts";

export const fxRateProvider = getHistoricalTwdRate;

// 2026-11-19（9項審查批次 item 一）：觀察期間完整度門檔需要比12個月觀察窗更長的歷史
// （往前再抓12個月，總共24個月）才能推算商品自己的常態配息頻率。見 completenessCheck.ts。
function twentyFourMonthWindowStart(period: ObservationPeriod): Date {
  return new Date(Date.UTC(period.start.getUTCFullYear(), period.start.getUTCMonth() - 12, period.start.getUTCDate()));
}

async function loadEtfRawInput(etfId: string, period: ObservationPeriod, pricedAsOf?: Date): Promise<ProductRawInput | null> {
  const etf = await prisma.etf.findUnique({
    where: { id: etfId },
    select: { id: true, code: true, name: true, currency: true, latestPrice: true, inceptionDate: true, category: true },
  });
  if (!etf) return null;

  // 2026-11-18（使用者實測回報核實）: $queryRaw對這種「不對應單一已知model欄位」的原始SQL，
  // 無法保證把Decimal欄位當成Decimal物件傳回來——有時會先轉成JS浮點數再傳回JS端，導致
  // 29.99這種值出現29.98999977這種浮點誤差尾數。明確cast成text再用Prisma.Decimal解析，
  // 全程不經過浮點數，就不會有這個問題。
  //
  // 2026-11-19（第二次審查item一.3）：pricedAsOf有值時（組合試算重用「獨立試算」已經顯示過的
  // 價格基準日，不是重新抓最新價），查「<= pricedAsOf的最新一筆」而不是「全域最新一筆」——避免
  // 同一次試算裡，獨立比較卡片跟組合明細因為兩次API請求之間資料庫被排程更新過，各自撈到不同
  // 的價格快照。沒有傳pricedAsOf（單檔／獨立比較的第一次試算）維持原行為：撈全域最新一筆。
  const priceRow = pricedAsOf
    ? await prisma.$queryRaw<Array<{ date: Date; close: string | null; source: string | null; source_url: string | null }>>(
        Prisma.sql`SELECT date, close::text AS close, source, source_url FROM etf_history WHERE etf_id = ${etfId} AND close IS NOT NULL AND date <= ${pricedAsOf} ORDER BY date DESC LIMIT 1`,
      )
    : await prisma.$queryRaw<Array<{ date: Date; close: string | null; source: string | null; source_url: string | null }>>(
        Prisma.sql`SELECT date, close::text AS close, source, source_url FROM etf_history WHERE etf_id = ${etfId} AND close IS NOT NULL ORDER BY date DESC LIMIT 1`,
      );
  const latest = priceRow[0];

  const events = await prisma.etfDistributionEvent.findMany({
    where: { etfId, exDate: { gte: period.start, lte: period.end }, amount: { gt: 0 } },
    select: { id: true, exDate: true, paymentDate: true, amount: true, currency: true, source: true, sourceRecordId: true, verificationStatus: true },
    orderBy: { exDate: "asc" },
  });
  const distributionEvents: RawDistributionEvent[] = events.map((e) => ({
    eventId: e.id,
    exDate: e.exDate,
    paymentDate: e.paymentDate,
    amount: e.amount,
    currency: e.currency,
    source: e.source,
    sourceUrl: null,
    verificationStatus: e.verificationStatus,
  }));

  // 2026-11-19（9項審查批次 item 一）：24個月窗口（含觀察期間本身）的正值配息除息日，只拿
  // exDate 做頻率推算，不需要金額/來源細節。
  const twentyFourMonthStart = twentyFourMonthWindowStart(period);
  const priorExDateRows = await prisma.etfDistributionEvent.findMany({
    where: { etfId, exDate: { gte: twentyFourMonthStart, lte: period.end }, amount: { gt: 0 } },
    select: { exDate: true },
    orderBy: { exDate: "asc" },
  });
  const hasFullTwentyFourMonthHistory = etf.inceptionDate != null && etf.inceptionDate.getTime() <= twentyFourMonthStart.getTime();

  const historyRows = await prisma.$queryRaw<Array<{ date: Date; close: string | null }>>(
    Prisma.sql`SELECT date, close::text AS close FROM etf_history WHERE etf_id = ${etfId} AND date >= ${period.start} AND date <= ${period.end} AND close IS NOT NULL ORDER BY date ASC`,
  );
  const priceSeries: PricePoint[] = historyRows.map((r) => ({ date: r.date.toISOString().slice(0, 10), price: Number(r.close) }));

  return {
    productId: etf.id,
    productType: "ETF",
    name: `${etf.name}（${etf.code}）`,
    currency: etf.currency,
    priceOrNav: latest?.close ?? etf.latestPrice ?? null,
    priceDate: latest?.date ?? null,
    priceSource: latest?.source ?? null,
    inceptionDate: etf.inceptionDate,
    distributionEvents,
    priceSeries,
    isReliablyLeveragedOrInverse: isReliablyLeveragedOrInverseCategory(etf.category),
    hasFullTwentyFourMonthHistory,
    last24MonthsPositiveExDates: priorExDateRows.map((r) => r.exDate),
  };
}

async function loadFundRawInput(fundId: string, period: ObservationPeriod, pricedAsOf?: Date): Promise<ProductRawInput | null> {
  const fund = await prisma.fund.findUnique({
    where: { id: fundId },
    select: { id: true, code: true, name: true, currency: true, latestNav: true, latestNavDate: true, inceptionDate: true, lastNavSource: true, dataSource: true, dataProvider: true },
  });
  if (!fund) return null;

  const navDisclosureOverrides = await getNavDisclosureOverrides([fund.id]);
  const navDisclosed = resolveNavDisclosed(fund.id, fund.latestNavDate, navDisclosureOverrides);

  // 2026-11-19（第二次審查item一.3）：同ETF，pricedAsOf有值時改查fund_history「<= pricedAsOf
  // 的最新一筆」，不用fund model上的latestNav/latestNavDate（那一定是全域最新，不是釘住某一天）。
  let pinnedNav: { date: Date; nav: string | null } | undefined;
  if (pricedAsOf && navDisclosed) {
    const pinnedRows = await prisma.$queryRaw<Array<{ date: Date; nav: string | null }>>(
      Prisma.sql`SELECT date, nav::text AS nav FROM fund_history WHERE fund_id = ${fundId} AND nav IS NOT NULL AND date <= ${pricedAsOf} ORDER BY date DESC LIMIT 1`,
    );
    pinnedNav = pinnedRows[0];
  }

  const events = await prisma.fundDistributionObservation.findMany({
    where: { fundId, exDate: { gte: period.start, lte: period.end }, distributionAmount: { gt: 0 } },
    select: { id: true, exDate: true, payDate: true, distributionAmount: true, distributionCurrency: true, source: true, sourceRecordId: true },
    orderBy: { exDate: "asc" },
  });
  const distributionEvents: RawDistributionEvent[] = events.map((e) => ({
    eventId: e.id,
    exDate: e.exDate,
    paymentDate: e.payDate,
    amount: e.distributionAmount,
    currency: e.distributionCurrency,
    source: e.source,
    sourceUrl: null,
  }));

  let zeroRecordFundClass: "ACCUMULATING" | "DISTRIBUTING" | undefined;
  if (distributionEvents.length === 0) {
    zeroRecordFundClass = resolveDistributionClassForZeroRecordFund(fund.name);
  }

  // 2026-11-19（9項審查批次 item 一）：同ETF，24個月窗口的正值配息除息日供頻率推算。
  // fund_distribution_observations 沒有 verificationStatus 欄位，RawDistributionEvent 的
  // verificationStatus 維持 undefined（dedup.ts 的 tie-break 規則2/3會接手處理）。
  const twentyFourMonthStart = twentyFourMonthWindowStart(period);
  const priorExDateRows = await prisma.fundDistributionObservation.findMany({
    where: { fundId, exDate: { gte: twentyFourMonthStart, lte: period.end }, distributionAmount: { gt: 0 } },
    select: { exDate: true },
    orderBy: { exDate: "asc" },
  });
  const hasFullTwentyFourMonthHistory = fund.inceptionDate != null && fund.inceptionDate.getTime() <= twentyFourMonthStart.getTime();

  const historyRows = await prisma.$queryRaw<Array<{ date: Date; nav: string | null }>>(
    Prisma.sql`SELECT date, nav::text AS nav FROM fund_history WHERE fund_id = ${fundId} AND date >= ${period.start} AND date <= ${period.end} AND nav IS NOT NULL ORDER BY date ASC`,
  );
  const priceSeries: PricePoint[] = historyRows.map((r) => ({ date: r.date.toISOString().slice(0, 10), price: Number(r.nav) }));

  return {
    productId: fund.id,
    productType: "FUND",
    name: `${fund.name}${fund.code ? `（${fund.code}）` : ""}`,
    currency: fund.currency,
    priceOrNav: navDisclosed ? (pricedAsOf ? pinnedNav?.nav ?? null : fund.latestNav) : null,
    priceDate: navDisclosed ? (pricedAsOf ? pinnedNav?.date ?? null : fund.latestNavDate) : null,
    priceSource: fund.lastNavSource ?? fund.dataSource ?? fund.dataProvider ?? null,
    inceptionDate: fund.inceptionDate,
    distributionEvents,
    priceSeries,
    zeroRecordFundClass,
    hasFullTwentyFourMonthHistory,
    last24MonthsPositiveExDates: priorExDateRows.map((r) => r.exDate),
  };
}

export async function loadProductRawInput(
  productType: "ETF" | "FUND",
  productId: string,
  period: ObservationPeriod,
  pricedAsOf?: Date,
): Promise<ProductRawInput | null> {
  return productType === "ETF" ? loadEtfRawInput(productId, period, pricedAsOf) : loadFundRawInput(productId, period, pricedAsOf);
}
