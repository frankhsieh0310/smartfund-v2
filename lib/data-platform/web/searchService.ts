import { localizedNameZhTw } from "@/lib/web/localized-name-zh-tw";
import { WebDataError } from "./errors.ts";
import { searchEtfs } from "./etfService.ts";
import { searchFunds } from "./fundService.ts";
import { searchFx } from "./fxService.ts";
import { searchIndices } from "./indexService.ts";
import { searchStocks } from "./stockService.ts";
import { primaryListingSymbolsFor } from "./primaryListingAliases.ts";
import { prisma } from "../../prisma.ts";
import { listGovernmentYieldSeries } from "../../services/governmentYieldService.ts";
import { buildProvenance } from "./provenance.ts";
import type { CoverageStatus, FreshnessStatus, Provenance } from "./types.ts";

// 2026-10-23（使用者核准，台灣買不到的就不要放）: CRYPTO從搜尋可選類型移除——加密貨幣不屬於
// 四類核心母體，也不是這四類需要的市場資料本身（獨立的加密貨幣瀏覽功能，不是任何ETF持股反查
// 的必要查詢路徑）。
export const SEARCH_ASSET_TYPES = ["STOCK", "ETF", "FUND", "INDEX", "DERIVATIVES", "FIXED_INCOME", "FX", "MACRO", "COMMODITY"] as const;
export type SearchAssetType = typeof SEARCH_ASSET_TYPES[number];
export type SearchType = "ALL" | SearchAssetType;
export const DEFAULT_TOTAL_LIMIT = 30;
export const MAX_TOTAL_LIMIT = 50;
export const MAX_PER_DOMAIN = 10;
const MAX_CANDIDATES_PER_DOMAIN = 50;
const MAX_MACRO_CANDIDATES = 500;

export interface UnifiedSearchResult {
  assetType: SearchAssetType;
  canonicalId: string;
  symbolOrCode: string | null;
  name: string;
  displayName: string;
  market: string | null;
  exchange: string | null;
  country: string | null;
  currency: string | null;
  latestValue: number | null;
  changePercent: number | null;
  asOfDate: string | null;
  lastUpdated: string | null;
  freshnessStatus: FreshnessStatus;
  coverageStatus: CoverageStatus;
  source: string | null;
  provenance: Provenance;
  detailHref: string | null;
  publicReady: boolean;
  fundCategory: string | null;
  fundSubcategory: string | null;
  // 2026-11-07（使用者核准定案，「淨值未公開」）: FUND限定——null代表非基金（其他資產類型一律
  // null，不適用這個判斷）；false代表這筆已經是navDisclosed===false（見fundService.ts），搜尋結果
  // 畫面要用「淨值未公開」取代latestValue的數字，不是顯示舊快取或0。判斷邏輯只在fundService.ts/
  // navDisclosure.ts算一次，這裡只是原樣轉傳。
  navDisclosed: boolean | null;
}

export interface GlobalSearchResponse {
  data: UnifiedSearchResult[];
  meta: { query: string; typesSearched: SearchAssetType[]; resultCount: number; partial: boolean; failedDomains: SearchAssetType[]; asOfDate: string | null; generatedAt: string };
  error: null;
}

type SearchableRow = { publicReady?: boolean; identity: { assetType: SearchAssetType; id: string; symbol: string; name: string; displayName: string; currency: string | null; market: string | null; country: string | null }; metrics: { priceOrNav: number | null; changePercent: number | null; asOfDate: string | null }; freshnessStatus?: FreshnessStatus; source?: string | null; fundCategory?: string | null; fundSubcategory?: string | null; navDisclosed?: boolean };
type DomainPayload = { data: SearchableRow[] | null; meta: { freshnessStatus: FreshnessStatus; source: string | null; asOfDate: string | null; lastUpdated: string | null; coverageStatus: CoverageStatus; provenance: Provenance } };

const identityPayload = (data: SearchableRow[], source: string | null = null): DomainPayload => ({
  data,
  meta: { freshnessStatus: "UNKNOWN", source, asOfDate: null, lastUpdated: null, coverageStatus: "PARTIAL_CURRENT", provenance: buildProvenance({ source }) },
});
const emptyMetrics = { priceOrNav: null, changePercent: null, asOfDate: null };

async function searchDerivatives(query: string): Promise<DomainPayload> {
  const contains = { contains: query, mode: "insensitive" as const };
  // Options removed from search per explicit decision (option_observations/option_contracts being
  // decommissioned) -- futures-only now.
  const futures = await prisma.futuresContract.findMany({ where: { OR: [{ contractSymbol: contains }, { underlying: contains }] }, orderBy: [{ expiration: "asc" }, { id: "asc" }], take: MAX_CANDIDATES_PER_DOMAIN });
  return identityPayload(
    futures.map((row) => ({ identity: { assetType: "DERIVATIVES" as const, id: row.id, symbol: row.contractSymbol, name: row.contractSymbol, displayName: `${row.underlying} ${row.contractSymbol}`, currency: row.currency, market: row.exchange, country: null }, metrics: emptyMetrics, source: row.source })),
  );
}

async function searchFixedIncome(query: string): Promise<DomainPayload> {
  const rows = await listGovernmentYieldSeries({ query }) as Array<Record<string, unknown>>;
  return identityPayload(rows.slice(0, MAX_CANDIDATES_PER_DOMAIN).map((row) => ({
    identity: { assetType: "FIXED_INCOME" as const, id: String(row.canonicalId), symbol: String(row.canonicalId), name: String(row.officialName), displayName: String(row.officialName), currency: String(row.currency ?? ""), market: String(row.authority ?? ""), country: String(row.jurisdiction ?? "") },
    metrics: emptyMetrics,
    source: typeof row.officialSource === "string" ? row.officialSource : null,
  })));
}

async function searchMacro(query: string): Promise<DomainPayload> {
  const contains = { contains: query, mode: "insensitive" as const };
  const rows = await prisma.economicSeries.findMany({ where: { OR: [{ seriesId: contains }, { code: contains }, { name: contains }] }, orderBy: [{ name: "asc" }, { id: "asc" }], take: MAX_MACRO_CANDIDATES });
  return identityPayload(rows.map((row) => ({ identity: { assetType: "MACRO" as const, id: row.id, symbol: row.seriesId, name: row.name, displayName: row.name, currency: null, market: row.provider, country: row.country }, metrics: emptyMetrics, source: row.source })));
}

async function searchMarketDomain(query: string, assetType: "COMMODITY"): Promise<DomainPayload> {
  const contains = { contains: query, mode: "insensitive" as const };
  const rows = await prisma.marketMaster.findMany({ where: { assetType, OR: [{ symbol: contains }, { name: contains }, { nameZh: contains }] }, orderBy: [{ name: "asc" }, { id: "asc" }], take: MAX_CANDIDATES_PER_DOMAIN });
  return identityPayload(rows.map((row) => ({ identity: { assetType, id: row.id, symbol: row.symbol, name: row.name, displayName: row.nameZh ?? row.name, currency: row.currency, market: row.exchange, country: row.country ?? row.region }, metrics: emptyMetrics, source: row.provider })));
}

const normalize = (value: string) => value.normalize("NFKC").toLocaleLowerCase("en-US").replace(/[^a-z0-9\p{L}]+/gu, "");
const words = (value: string) => value.normalize("NFKC").toLocaleLowerCase("en-US").split(/[^a-z0-9\p{L}]+/gu).filter(Boolean);
const hrefFor = (type: SearchAssetType, symbol: string) => {
  const encoded = encodeURIComponent(symbol);
  if (type === "STOCK") return `/stocks/${encoded}`;
  if (type === "ETF") return `/etf/${encoded}`;
  if (type === "FUND") return `/funds?q=${encoded}`;
  if (type === "INDEX") return `/indices/${encoded}`;
  return `/markets?q=${encoded}`;
};
const rank = (row: UnifiedSearchResult, query: string) => {
  const term = normalize(query);
  const rawTerm = query.normalize("NFKC").trim().toLocaleLowerCase("en-US");
  const rawSymbol = (row.symbolOrCode ?? "").normalize("NFKC").trim().toLocaleLowerCase("en-US");
  const symbol = normalize(row.symbolOrCode ?? "");
  const name = normalize(row.name);
  const display = normalize(row.displayName);
  const taiwanBareCode = /^\d{4,6}$/.test(rawTerm);
  const taiwanSymbol = /\.(tw|two)$/i.test(rawSymbol);
  const taiwanIdentity = row.country === "TW" || /taiwan|twse|tpex/i.test(`${row.country ?? ""} ${row.market ?? ""} ${row.exchange ?? ""}`);
  const tsmcAlias = ["台積電", "台灣積體電路", "tsmc"].includes(rawTerm);
  if ((taiwanBareCode && taiwanSymbol && rawSymbol.replace(/\.(tw|two)$/i, "") === rawTerm) || (tsmcAlias && rawSymbol === "2330.tw")) return -2;
  if (row.assetType === "STOCK" && primaryListingSymbolsFor(query).some((symbol) => symbol.toLocaleLowerCase("en-US") === rawSymbol)) return -1;
  if (rawSymbol === rawTerm) return 0;
  if (symbol === term) return 1;
  if (taiwanBareCode && taiwanIdentity && symbol.startsWith(term)) return 1;
  if (row.assetType === "MACRO" && term === "gdp" && (name.includes("grossdomesticproduct") || display.includes("grossdomesticproduct"))) return 2;
  if (name === term || display === term) return 2;
  if (symbol.startsWith(term)) return 3;
  if (name.startsWith(term) || display.startsWith(term)) return 4;
  if (words(row.name).includes(rawTerm) || words(row.displayName).includes(rawTerm)) return 5;
  return 6;
};
const domainTieRank = (row: UnifiedSearchResult, query: string) => normalize(query).length === 3 && row.assetType === "FX" ? 0 : 1;
// Primary-listing tiebreak (STOCK only): when a name/ticker search ties on `rank`, a company's primary
// listing (NASDAQ/NYSE/TWSE/TPEx) should outrank secondary foreign listings and trackers on the same
// name (e.g. "Microsoft" was surfacing an LSE cross-listing ahead of NASDAQ:MSFT). Same primary-exchange
// set already used by current-market-data's own ORDER BY CASE — kept consistent rather than inventing a
// second convention. ETF/FUND/etc. results are unaffected (they don't have this multi-listing problem).
const PRIMARY_STOCK_EXCHANGES = new Set(["NASDAQ", "NYSE", "TWSE", "TPEx", "TPEX", "KSC", "JPX", "HKG", "AMS", "SHH", "SHZ", "ASX", "TOR", "EBS", "STO", "SES"]);
// Tiers: 0 primary exchange, 1 other exchange, 2 ADR / depositary receipt, 3 SPAC.
const primaryListingRank = (row: UnifiedSearchResult) => {
  if (row.assetType !== "STOCK") return 0;
  const name = `${row.name} ${row.displayName}`;
  if (/SPAC|acquisition corp/i.test(name)) return 3;
  if (/depositary (shares|receipt)|ADR|CDR/i.test(name)) return 2;
  return PRIMARY_STOCK_EXCHANGES.has(row.exchange ?? "") ? 0 : 1;
};

const runners: Record<SearchAssetType, (query: string) => Promise<DomainPayload>> = {
  STOCK: async (query) => {
    const main = await searchStocks(query, { page: 1, pageSize: MAX_CANDIDATES_PER_DOMAIN }) as unknown as DomainPayload;
    const aliasSymbols = primaryListingSymbolsFor(query);
    if (!aliasSymbols.length) return main;
    const extra = await Promise.all(aliasSymbols.map((symbol) => searchStocks(symbol, { page: 1, pageSize: 5 }) as unknown as Promise<DomainPayload>));
    const seen = new Set((main.data ?? []).map((row) => row.identity.id));
    const injected = extra.flatMap((payload) => payload.data ?? []).filter((row) => aliasSymbols.includes(row.identity.symbol) && !seen.has(row.identity.id));
    return { ...main, data: [...injected, ...(main.data ?? [])] };
  },
  ETF: (query) => searchEtfs(query, { page: 1, pageSize: MAX_PER_DOMAIN }) as Promise<DomainPayload>,
  FUND: (query) => searchFunds(query, { page: 1, pageSize: MAX_PER_DOMAIN }) as Promise<DomainPayload>,
  INDEX: (query) => searchIndices(query, { page: 1, pageSize: MAX_CANDIDATES_PER_DOMAIN }) as Promise<DomainPayload>,
  DERIVATIVES: searchDerivatives,
  FIXED_INCOME: searchFixedIncome,
  FX: (query) => searchFx(query, { page: 1, pageSize: MAX_CANDIDATES_PER_DOMAIN }) as Promise<DomainPayload>,
  MACRO: searchMacro,
  COMMODITY: (query) => searchMarketDomain(query, "COMMODITY"),
};

export async function globalSearch(input: { query: string; type?: SearchType; limit?: number }): Promise<GlobalSearchResponse> {
  const query = input.query.trim();
  if (!query || query.length > 100) throw new WebDataError("INVALID_QUERY", "Search query must contain between 1 and 100 characters.");
  const type = input.type ?? "ALL";
  if (type !== "ALL" && !SEARCH_ASSET_TYPES.includes(type)) throw new WebDataError("INVALID_QUERY", "Unsupported asset type.");
  const limit = Math.min(Math.max(Math.trunc(input.limit ?? DEFAULT_TOTAL_LIMIT), 1), MAX_TOTAL_LIMIT);
  // 2026-11-18（使用者核准定案）: FIXED_INCOME（公債/固定收益）資料的每日更新機制目前還沒建立
  // （bond_market_observations/yield_curve_points 停更，government-yield-official Railway
  // 服務也是Offline，見review-output/2026-11-18_bond_yield_staleness_report.md），上架前先不
  // 讓使用者從全站搜尋（type=ALL）意外導覽進這批可能是過期資料的資產；單獨指定
  // type=FIXED_INCOME 仍可查（保留給內部/未來機制建好後使用），只排除在「全部類型」聚合裡。
  // 2026-11-28（使用者驗收回報）: 期貨合約symbol一律"FUT_"開頭，子字串搜尋時幾乎任何
  // 單字母/短查詢都會被期貨淹沒（App本身沒有期貨功能/詳情頁，這些結果連點進去都沒地方
  // 去）。跟上面FIXED_INCOME同一個做法：只排除在「全部類型」聚合裡，單獨指定
  // type=DERIVATIVES（有需要用到期貨的頁面，例如技術選股/商品反查若之後要擴充）仍可查。
  const types = type === "ALL" ? SEARCH_ASSET_TYPES.filter((t) => t !== "FIXED_INCOME" && t !== "DERIVATIVES") : [type];
  const stockQuery = ["tsmc", "台灣積體電路"].includes(normalize(query)) ? "2330.TW" : query;
  const settled = await Promise.allSettled(types.map(async (assetType) => ({ assetType, response: await runners[assetType](assetType === "STOCK" ? stockQuery : query) })));
  const failedDomains: SearchAssetType[] = [];
  const results: UnifiedSearchResult[] = [];
  const dates: string[] = [];
  for (let index = 0; index < settled.length; index += 1) {
    const outcome = settled[index];
    const assetType = types[index];
    if (outcome.status === "rejected") { failedDomains.push(assetType); continue; }
    const response = outcome.value.response;
    if (response.meta.asOfDate) dates.push(response.meta.asOfDate);
    for (const row of response.data ?? []) {
      const source = row.source ?? response.meta.source;
      const asOfDate = row.metrics.asOfDate ?? response.meta.asOfDate;
      const provenance = buildProvenance({ source, sourceRecordId: row.identity.id, asOfDate, lastUpdated: response.meta.lastUpdated });
      const effectiveFreshness=row.freshnessStatus ?? response.meta.freshnessStatus; const publicReady=row.publicReady ?? (["STOCK","ETF"].includes(assetType) && row.metrics.priceOrNav !== null && Boolean(asOfDate) && response.meta.coverageStatus === "FULL" && !["UNKNOWN","UNAVAILABLE","STALE"].includes(effectiveFreshness)); results.push({ assetType, canonicalId: row.identity.id, symbolOrCode: row.identity.symbol || null, name: row.identity.name, displayName: localizedNameZhTw(row.identity.symbol, row.identity.displayName), market: row.identity.market, exchange: row.identity.market, country: row.identity.country, currency: row.identity.currency, latestValue: row.metrics.priceOrNav, changePercent: row.metrics.changePercent, asOfDate, lastUpdated: provenance.lastUpdated, freshnessStatus: effectiveFreshness, coverageStatus: response.meta.coverageStatus, source, provenance, publicReady, detailHref: publicReady ? hrefFor(assetType, row.identity.symbol) : null, fundCategory: row.fundCategory ?? null, fundSubcategory: row.fundSubcategory ?? null, navDisclosed: assetType === "FUND" ? row.navDisclosed ?? true : null });
    }
  }
  if (failedDomains.length === types.length) throw new WebDataError("DATA_UNAVAILABLE", "Canonical search domains are temporarily unavailable.");
  const unique = [...new Map(results.map((row) => [`${row.assetType}:${row.canonicalId}`, row])).values()];
  unique.sort((left, right) => rank(left, query) - rank(right, query) || domainTieRank(left, query) - domainTieRank(right, query) || primaryListingRank(left) - primaryListingRank(right) || left.assetType.localeCompare(right.assetType) || (left.symbolOrCode ?? "").localeCompare(right.symbolOrCode ?? "") || left.canonicalId.localeCompare(right.canonicalId));
  return { data: unique.slice(0, limit), meta: { query, typesSearched: types, resultCount: Math.min(unique.length, limit), partial: failedDomains.length > 0, failedDomains, asOfDate: dates.sort().at(-1) ?? null, generatedAt: new Date().toISOString() }, error: null };
}



