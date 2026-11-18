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

async function loadEtfRawInput(etfId: string, period: ObservationPeriod): Promise<ProductRawInput | null> {
  const etf = await prisma.etf.findUnique({
    where: { id: etfId },
    select: { id: true, code: true, name: true, currency: true, latestPrice: true, inceptionDate: true, category: true },
  });
  if (!etf) return null;

  // 2026-11-18（使用者實測回報核實）: $queryRaw對這種「不對應單一已知model欄位」的原始SQL，
  // 無法保證把Decimal欄位當成Decimal物件傳回來——有時會先轉成JS浮點數再傳回JS端，導致
  // 29.99這種值出現29.98999977這種浮點誤差尾數。明確cast成text再用Prisma.Decimal解析，
  // 全程不經過浮點數，就不會有這個問題。
  const priceRow = await prisma.$queryRaw<Array<{ date: Date; close: string | null; source: string | null; source_url: string | null }>>(
    Prisma.sql`SELECT date, close::text AS close, source, source_url FROM etf_history WHERE etf_id = ${etfId} AND close IS NOT NULL ORDER BY date DESC LIMIT 1`,
  );
  const latest = priceRow[0];

  const events = await prisma.etfDistributionEvent.findMany({
    where: { etfId, exDate: { gte: period.start, lte: period.end }, amount: { gt: 0 } },
    select: { id: true, exDate: true, paymentDate: true, amount: true, currency: true, source: true, sourceRecordId: true },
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
  }));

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
  };
}

async function loadFundRawInput(fundId: string, period: ObservationPeriod): Promise<ProductRawInput | null> {
  const fund = await prisma.fund.findUnique({
    where: { id: fundId },
    select: { id: true, code: true, name: true, currency: true, latestNav: true, latestNavDate: true, inceptionDate: true, lastNavSource: true, dataSource: true, dataProvider: true },
  });
  if (!fund) return null;

  const navDisclosureOverrides = await getNavDisclosureOverrides([fund.id]);
  const navDisclosed = resolveNavDisclosed(fund.id, fund.latestNavDate, navDisclosureOverrides);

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

  const historyRows = await prisma.$queryRaw<Array<{ date: Date; nav: string | null }>>(
    Prisma.sql`SELECT date, nav::text AS nav FROM fund_history WHERE fund_id = ${fundId} AND date >= ${period.start} AND date <= ${period.end} AND nav IS NOT NULL ORDER BY date ASC`,
  );
  const priceSeries: PricePoint[] = historyRows.map((r) => ({ date: r.date.toISOString().slice(0, 10), price: Number(r.nav) }));

  return {
    productId: fund.id,
    productType: "FUND",
    name: `${fund.name}${fund.code ? `（${fund.code}）` : ""}`,
    currency: fund.currency,
    priceOrNav: navDisclosed ? fund.latestNav : null,
    priceDate: navDisclosed ? fund.latestNavDate : null,
    priceSource: fund.lastNavSource ?? fund.dataSource ?? fund.dataProvider ?? null,
    inceptionDate: fund.inceptionDate,
    distributionEvents,
    priceSeries,
    zeroRecordFundClass,
  };
}

export async function loadProductRawInput(
  productType: "ETF" | "FUND",
  productId: string,
  period: ObservationPeriod,
): Promise<ProductRawInput | null> {
  return productType === "ETF" ? loadEtfRawInput(productId, period) : loadFundRawInput(productId, period);
}
