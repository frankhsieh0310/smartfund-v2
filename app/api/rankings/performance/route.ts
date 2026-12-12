// Function 3 (基金 / ETF 排行中心) — unified real-data ranking API over the full canonical
// product universe. Every dimension maps to a column/source already populated in production;
// nothing is self-calculated. Dividend yield reuses the same materialized values as Function 6
// (lib/yahoo/distributionYield.ts's etfs.dividend_yield column for ETF, the offline
// lib/yahoo/fundYieldRanking.ts snapshot for Fund) — never a live re-fetch, never a self-computed
// trailing yield. Morningstar reuses funds.morningstar, synced by lib/yahoo/fundIngest.ts from
// Yahoo's own quoteSummary.morningStarOverallRating (a real Morningstar passthrough, not invented).
//
// 繁中前台硬規則: every result must carry a reliable Chinese display name (name matches the CJK
// range). A product without one stays in the backend universe (full-universe counts below still
// count it) but never surfaces in this ranking list — no AI translation, no English-name fallback
// into the main list. If a dimension has zero real data within the Chinese-eligible universe, the
// dimension is reported unsupported rather than shown empty or backed by fabricated numbers.
import { prisma } from "@/lib/prisma";
import { readFundYieldSnapshot, rankFundYields } from "@/lib/yahoo/fundYieldRanking";
import { categoriesForBucket } from "@/lib/data-platform/categoryClassification";
import { classifyEtfsOfficial } from "@/lib/data-platform/officialEtfCategory";
import { getCoreUniverseFundIds } from "@/lib/tw-purchasable/coreUniverseFilter";

// 2026-10-19（使用者商品範圍規則，最高層）: 排行榜只列「台灣買得到」的核心母體。ETF 用子查詢
// 直接內嵌進各支 SQL（跟既有 categoryClause 同一種寫法）；FUND 的三個 raw SQL block 也用同一個
// 子查詢字串，唯一例外是 FUND DIVIDEND_YIELD 走離線 snapshot（不是 SQL），改成後置用
// getCoreUniverseFundIds() 過濾。
const CORE_ETF_FILTER_SQL = `AND id IN (SELECT asset_id FROM tw_purchasable_classification WHERE asset_type = 'ETF' AND status = 'APPROVED')`;
const CORE_FUND_FILTER_SQL = `AND f.id IN (SELECT asset_id FROM tw_purchasable_classification WHERE asset_type = 'FUND' AND status = 'APPROVED')`;
// 2026-11-07（使用者核准定案，「淨值未公開」）: 排行榜是「挑出表現最好/最差」的名次，不是完整
// 清單——淨值未公開（含從未申報過）的級別在這裡直接排除在排名之外，不佔名次、不顯示舊快取的
// NAV/績效數字（跟fundService.ts/navDisclosure.ts同一套30天新鮮度判斷，這裡用latest_nav_date
// 本身，不查官方CSV，理由同navDisclosure.ts：這批資料本輪已逐一核對過官方來源，全部是官方未
// 公開）。跟詳情頁/清單頁「照常顯示、標示淨值未公開」的處理不同——這裡是排行榜專屬的簡化，使用者
// 若要改成「照常顯示、排最後」再回來改這個SQL filter。
const NAV_DISCLOSED_FILTER_SQL = `AND f.latest_nav_date IS NOT NULL AND f.latest_nav_date >= CURRENT_DATE - INTERVAL '30 days'`;

const headers = { "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" };
const ZH = "[一-鿿]";
const ASSET_CATEGORY_BUCKETS = ["STOCK", "BOND", "COMMODITY", "MIXED", "LEVERAGE_INVERSE"] as const;
type AssetCategoryBucketParam = (typeof ASSET_CATEGORY_BUCKETS)[number];

// VERIFIED this round via a live GROUP BY: etfs.category (the 187-value Morningstar taxonomy) is
// populated almost exclusively for the English-named global/US ETF universe — of the 349 ETFs with
// a Chinese name (the ONLY ones this endpoint's ZH gate ever surfaces), 348 have category=NULL.
// Category-only filtering would make every bucket return empty for the entire user-facing TW/ZH
// universe this ranking center actually serves. Falls back to a name-keyword classifier for the
// ZH universe (108 bond ETFs / 7 commodity ETFs found this way, VERIFIED by sampling) — STOCK is
// "ZH-named, not bond-by-name, not commodity-by-name, and not category-classified as
// BOND/COMMODITY/MIXED on the rare row that does have a category", which matches the real shape of
// the TW ETF market (overwhelmingly equity, with debt/commodity ETFs reliably marked in their own
// name per TWSE/TPEx naming convention).
const BOND_NAME_PATTERN = "債";
const COMMODITY_NAME_PATTERN = "原油|黃金|白銀|商品|石油|布蘭特|天然氣|農產品";
// 2026-11-06 TestFlight build 1 回報項目 15/16: 槓桿／反向是獨立一類，不能混在股票型（或債券/
// 商品）裡。對這個端點實際服務的 ZH/TW 母體來說，證交所代碼後綴本身就是官方、無歧義的判斷依據
// （L=槓桿、R=反向，見 officialEtfCategory.ts 同一套邏輯），比用中文名稱關鍵字猜可靠，所以這裡
// 直接用 code 後綴，不是 category 欄位（跟 BOND/COMMODITY 沿用既有 name 關鍵字一致的做法）。
const LEVERAGE_INVERSE_CODE_PATTERN = "(L|R)$";

function etfCategoryFilter(bucket: string | null): { clause: string; values: string[] } {
  if (!bucket || !ASSET_CATEGORY_BUCKETS.includes(bucket as AssetCategoryBucketParam)) return { clause: "", values: [] };
  if (bucket === "LEVERAGE_INVERSE") return { clause: `AND (code ~ '${LEVERAGE_INVERSE_CODE_PATTERN}' OR category = ANY($4::text[]))`, values: categoriesForBucket("LEVERAGE_INVERSE") };
  if (bucket === "BOND") return { clause: `AND code !~ '${LEVERAGE_INVERSE_CODE_PATTERN}' AND (name ~ '${BOND_NAME_PATTERN}' OR category = ANY($4::text[]))`, values: categoriesForBucket("BOND") };
  if (bucket === "COMMODITY") return { clause: `AND code !~ '${LEVERAGE_INVERSE_CODE_PATTERN}' AND (name ~ '${COMMODITY_NAME_PATTERN}' OR category = ANY($4::text[]))`, values: categoriesForBucket("COMMODITY") };
  if (bucket === "MIXED") return { clause: "AND category = ANY($4::text[])", values: categoriesForBucket("MIXED") };
  // STOCK: exclude anything the bond/commodity name patterns, a leveraged/inverse code suffix, or a
  // non-stock category would catch.
  return {
    clause: `AND code !~ '${LEVERAGE_INVERSE_CODE_PATTERN}' AND name !~ '${BOND_NAME_PATTERN}' AND name !~ '${COMMODITY_NAME_PATTERN}' AND (category IS NULL OR NOT (category = ANY($4::text[])))`,
    values: [...categoriesForBucket("BOND"), ...categoriesForBucket("COMMODITY"), ...categoriesForBucket("MIXED"), ...categoriesForBucket("LEVERAGE_INVERSE")],
  };
}

const ETF_PERIOD_COLUMN: Record<string, string> = {
  "1M": "return_1m", "3M": "return_3m", "6M": "return_6m", "1Y": "return_1y", "3Y": "return_3y", "5Y": "return_5y",
};
const FUND_PERIOD_COLUMN: Record<string, string> = { "1Y": "return_1y", "3Y": "return_3y", "5Y": "return_5y" };
// 2026-11-28（ChatGPT最嚴格審查第4項）: 成立未滿一期（例如成立8個月的商品卻出現在「一年」
// 排行）不該列入——這些常數是內部固定值（不是使用者輸入），直接interpolate進SQL跟這個檔案
// 其他地方既有的做法一致。inception_date為NULL(查無成立日)時維持顯示，不是「查無資料就當
// 作太年輕排除」，缺資料跟「確定成立不到這麼久」是兩件不同的事，不能混為一談。
const PERIOD_MIN_AGE_INTERVAL: Record<string, string> = {
  "1M": "1 month", "3M": "3 months", "6M": "6 months", "1Y": "1 year", "3Y": "3 years", "5Y": "5 years",
};
// 1M/3M/6M/YTD have no flat funds.return_* column, but real values exist per-fund in
// fund_risk_metrics (latest as_of_date per fund) — a separate, smaller (702-fund) real dataset,
// not a fabricated fallback.
const FUND_RISK_METRIC_CODE: Record<string, string> = { "1M": "RETURN_1M", "3M": "RETURN_3M", "6M": "RETURN_6M", "YTD": "RETURN_YTD" };

const fmtPct = (v: number) => `${v >= 0 ? "+" : ""}${v.toFixed(2)}%`;
const fmtStars = (v: number) => "★".repeat(v) + "☆".repeat(5 - v);
const fmtAum = (v: number, currency: string) => `${currency} ${Math.round(v).toLocaleString("zh-TW")}`;
const fmtVolume = (v: number) => `${Math.round(v).toLocaleString("zh-TW")} 股`;

// Attaches each row's classificationBasis (OFFICIAL / KEYWORD_FALLBACK / UNCLASSIFIED) per
// lib/data-platform/officialEtfCategory.ts — called only when a ?category= filter was requested,
// so unfiltered requests pay no extra cost. Per instruction: official TWSE/TPEx 基金類型 is the
// primary source, name-keyword is disclosed as fallback only where the official type itself can't
// disambiguate (槓桿/反向, 指數股票型期貨信託基金).
async function withClassificationBasis<T extends { code: string; name: string }>(rows: T[], categoryRequested: boolean): Promise<Array<T & { classificationBasis?: string }>> {
  if (!categoryRequested || rows.length === 0) return rows;
  const basisMap = await classifyEtfsOfficial(rows.map((r) => ({ code: r.code, name: r.name })));
  return rows.map((r) => ({ ...r, classificationBasis: basisMap.get(r.code)?.basis }));
}

function unsupported(assetType: string, rankingType: string, page: number, limit: number, reason: string) {
  return Response.json({ assetType, rankingType, supported: false, total: 0, page, limit, hasMore: false, results: [], reason }, { headers });
}

export async function GET(request: Request) {
  const q = new URL(request.url).searchParams;
  const assetType = q.get("assetType") === "FUND" ? "FUND" : "ETF";
  const rankingType = (q.get("rankingType") ?? "PERFORMANCE").toUpperCase();
  const period = (q.get("period") ?? "1Y").toUpperCase();
  const sort = q.get("sort") === "asc" ? "ASC" : "DESC";
  const limit = Math.min(100, Math.max(1, Number(q.get("limit") ?? 50)));
  const page = Math.max(1, Number(q.get("page") ?? 1));
  const offset = (page - 1) * limit;

  if (assetType === "ETF") {
    const { clause: categoryClause, values: categoryValues } = etfCategoryFilter(q.get("category"));
    if (rankingType === "PERFORMANCE") {
      const column = ETF_PERIOD_COLUMN[period];
      if (!column) return unsupported(assetType, rankingType, page, limit, "UNSUPPORTED_PERIOD");
      const minAgeInterval = PERIOD_MIN_AGE_INTERVAL[period];
      const minAgeClause = minAgeInterval
        ? `AND (etfs.inception_date IS NULL OR etfs.inception_date <= now() - interval '${minAgeInterval}')`
        : "";
      // 2026-11-06 TestFlight build 1 回報項目 19: 排行中心原本直接讀 etfs.return_1y 等六個直寫
      // 欄位——這些欄位跟 etf_performances（lib/etf-returns-sync 真正逐日寫入、以 date 為準的來源
      // 表）是兩份分開維護的拷貝，同一輪排程內等到 writeEtfsRankingColumnsBatch 才會同步，VERIFIED
      // 兩者會不同步：對 303 檔 ZH/核准 ETF 做全量比對，20+ 檔的 etfs.return_1y 跟當天
      // etf_performances 最新一列的值對不上（例如 00715L 當天在 etfs 還停在前一天的 259.78%，
      // etf_performances 已經是當天 201.17%）——使用者在 App 排行頁看到的正是這個被落後拷貝卡住
      // 的舊數字。改成直接取每檔 etf_performances 依 date 排序的最新一列，不再經過 etfs 這份二手
      // 拷貝，徹底消除這個不同步窗口（覆蓋率驗證過：兩種讀法都是 303 檔，不會因此漏資料）。
      // 2026-11-08（使用者核准定案，排行混入舊日期資料修正）: 先把 WHERE 篩選過的候選集合算出
      // 「這批裡最新的基準日」，基準日比最新基準日早超過一個營業日的一律 stale=true，排序時沉到
      // 最後（但仍早於真正沒有數字的列，那些列本來就被 ${column} IS NOT NULL 濾掉了）。
      const rows = await prisma.$queryRawUnsafe<Array<{
        id: string; code: string; name: string; exchange: string | null; value: string; latest_price: string | null; price_date: string | null; perf_date: string | null; stale: boolean; total: string;
      }>>(
        `WITH latest_perf AS (
           SELECT DISTINCT ON (etf_id) etf_id, date, ${column} FROM etf_performances ORDER BY etf_id, date DESC
         ), eligible AS (
           SELECT etfs.id, etfs.code, etfs.name, etfs.exchange, latest_perf.${column} AS value,
                  etfs.latest_price, etfs.price_updated_at, latest_perf.date AS perf_date
             FROM etfs JOIN latest_perf ON latest_perf.etf_id = etfs.id
            WHERE etfs.is_active = true AND latest_perf.${column} IS NOT NULL AND etfs.name ~ $3 ${categoryClause} ${CORE_ETF_FILTER_SQL} ${minAgeClause}
         ), maxd AS (SELECT MAX(perf_date) AS d FROM eligible)
         SELECT eligible.id, eligible.code, eligible.name, eligible.exchange, eligible.value::text AS value,
                eligible.latest_price::text, eligible.price_updated_at::text AS price_date, eligible.perf_date::text AS perf_date,
                (eligible.perf_date < (SELECT CASE EXTRACT(ISODOW FROM maxd.d)::int WHEN 1 THEN maxd.d - 3 ELSE maxd.d - 1 END FROM maxd)) AS stale,
                COUNT(*) OVER ()::text AS total
           FROM eligible, maxd
          ORDER BY stale ASC, eligible.value ${sort} LIMIT $1 OFFSET $2`,
        limit, offset, ZH, ...(categoryValues.length ? [categoryValues] : []),
      );
      const total = rows.length ? Number(rows[0].total) : 0;
      const annotated = await withClassificationBasis(rows, categoryValues.length > 0);
      return Response.json({
        assetType, rankingType, period, supported: true, total, page, limit, hasMore: offset + rows.length < total,
        results: annotated.map((r) => ({
          id: r.id, code: r.code, name: r.name, exchange: r.exchange, metricValue: Number(r.value), metricDisplay: fmtPct(Number(r.value)),
          price: r.latest_price !== null ? Number(r.latest_price) : null, priceDate: r.price_date, metricAsOfDate: r.perf_date,
          metricStale: r.stale, classificationBasis: r.classificationBasis,
        })),
      }, { headers });
    }
    if (rankingType === "AUM") {
      const rows = await prisma.$queryRawUnsafe<Array<{
        id: string; code: string; name: string; exchange: string | null; aum: string; currency: string; latest_price: string | null; price_date: string | null; total: string;
      }>>(
        `SELECT id, code, name, exchange, aum::text AS aum, currency, latest_price::text AS latest_price, price_updated_at::text AS price_date,
                COUNT(*) OVER ()::text AS total
           FROM etfs WHERE is_active = true AND aum IS NOT NULL AND name ~ $3 ${categoryClause} ${CORE_ETF_FILTER_SQL}
          ORDER BY etfs.aum ${sort} LIMIT $1 OFFSET $2`,
        limit, offset, ZH, ...(categoryValues.length ? [categoryValues] : []),
      );
      const total = rows.length ? Number(rows[0].total) : 0;
      const annotated = await withClassificationBasis(rows, categoryValues.length > 0);
      return Response.json({
        assetType, rankingType, supported: true, total, page, limit, hasMore: offset + rows.length < total,
        results: annotated.map((r) => ({
          id: r.id, code: r.code, name: r.name, exchange: r.exchange, metricValue: Number(r.aum), metricDisplay: fmtAum(Number(r.aum), r.currency),
          price: r.latest_price !== null ? Number(r.latest_price) : null, priceDate: r.price_date,
          classificationBasis: r.classificationBasis,
        })),
      }, { headers });
    }
    if (rankingType === "VOLUME") {
      const rows = await prisma.$queryRawUnsafe<Array<{
        id: string; code: string; name: string; exchange: string | null; volume: string; latest_price: string | null; price_date: string | null; total: string;
      }>>(
        `SELECT id, code, name, exchange, volume::text AS volume, latest_price::text AS latest_price, price_updated_at::text AS price_date,
                COUNT(*) OVER ()::text AS total
           FROM etfs WHERE is_active = true AND volume IS NOT NULL AND name ~ $3 ${categoryClause} ${CORE_ETF_FILTER_SQL}
          ORDER BY etfs.volume ${sort} LIMIT $1 OFFSET $2`,
        limit, offset, ZH, ...(categoryValues.length ? [categoryValues] : []),
      );
      const total = rows.length ? Number(rows[0].total) : 0;
      const annotated = await withClassificationBasis(rows, categoryValues.length > 0);
      return Response.json({
        assetType, rankingType, supported: true, total, page, limit, hasMore: offset + rows.length < total,
        results: annotated.map((r) => ({
          id: r.id, code: r.code, name: r.name, exchange: r.exchange, metricValue: Number(r.volume), metricDisplay: fmtVolume(Number(r.volume)),
          price: r.latest_price !== null ? Number(r.latest_price) : null, priceDate: r.price_date,
          classificationBasis: r.classificationBasis,
        })),
      }, { headers });
    }
    if (rankingType === "DIVIDEND_YIELD") {
      // Same materialized column + filters as the frozen Function 6 (lib/yahoo/distributionYield.ts
      // getEtfYahooYieldRanking) — TWD, bare (non-suffixed) code only — just with real OFFSET pagination
      // added, which that limit-only helper doesn't support.
      const rows = await prisma.$queryRawUnsafe<Array<{
        id: string; code: string; name: string; exchange: string | null; dividend_yield: string; latest_price: string | null; price_date: string | null; total: string;
      }>>(
        `SELECT id, code, name, exchange, dividend_yield::text AS dividend_yield, latest_price::text AS latest_price, price_updated_at::date::text AS price_date,
                COUNT(*) OVER ()::text AS total
           FROM etfs
          WHERE is_active = true AND currency = 'TWD' AND code !~ '\\.' AND dividend_yield IS NOT NULL AND name ~ $3 ${categoryClause} ${CORE_ETF_FILTER_SQL}
          ORDER BY etfs.dividend_yield ${sort} LIMIT $1 OFFSET $2`,
        limit, offset, ZH, ...(categoryValues.length ? [categoryValues] : []),
      );
      const total = rows.length ? Number(rows[0].total) : 0;
      const annotated = await withClassificationBasis(rows, categoryValues.length > 0);
      return Response.json({
        assetType, rankingType, supported: true, total, page, limit, hasMore: offset + rows.length < total,
        results: annotated.map((r) => {
          const pct = Number(r.dividend_yield) * 100;
          return {
            id: r.id, code: r.code, name: r.name, exchange: r.exchange, metricValue: pct, metricDisplay: `${pct.toFixed(2)}%`,
            price: r.latest_price !== null ? Number(r.latest_price) : null, priceDate: r.price_date,
            classificationBasis: r.classificationBasis,
          };
        }),
      }, { headers });
    }
    if (rankingType === "BETA") {
      const rows = await prisma.$queryRawUnsafe<Array<{
        id: string; code: string; name: string; exchange: string | null; beta: string; latest_price: string | null; price_date: string | null; total: string;
      }>>(
        `SELECT id, code, name, exchange, beta::text AS beta, latest_price::text AS latest_price, price_updated_at::text AS price_date,
                COUNT(*) OVER ()::text AS total
           FROM etfs WHERE is_active = true AND beta IS NOT NULL AND name ~ $3 ${categoryClause} ${CORE_ETF_FILTER_SQL}
          ORDER BY etfs.beta ${sort} LIMIT $1 OFFSET $2`,
        limit, offset, ZH, ...(categoryValues.length ? [categoryValues] : []),
      );
      const total = rows.length ? Number(rows[0].total) : 0;
      const annotated = await withClassificationBasis(rows, categoryValues.length > 0);
      return Response.json({
        assetType, rankingType, supported: true, total, page, limit, hasMore: offset + rows.length < total,
        results: annotated.map((r) => ({
          id: r.id, code: r.code, name: r.name, exchange: r.exchange, metricValue: Number(r.beta), metricDisplay: Number(r.beta).toFixed(2),
          price: r.latest_price !== null ? Number(r.latest_price) : null, priceDate: r.price_date,
          classificationBasis: r.classificationBasis,
        })),
      }, { headers });
    }
    return unsupported(assetType, rankingType, page, limit, "NO_REAL_DATA");
  }

  // FUND
  // funds.category uses the same 187-value taxonomy as etfs.category (Morningstar-style, plus
  // native Chinese labels like 股票型/固定收益型/平衡型(混合型) for domestic funds) --
  // categoryClassification.ts's sets already cover both, so funds reuse it directly (no separate
  // SITCA 類型代號 decode was completed this round -- that code scheme, e.g. "AA1"/"AC12", has no
  // published lookup table found in the time available; disclosed gap, not guessed).
  const fundCategoryBucket = q.get("category");
  const fundCategoryValues = fundCategoryBucket && ASSET_CATEGORY_BUCKETS.includes(fundCategoryBucket as AssetCategoryBucketParam)
    ? categoriesForBucket(fundCategoryBucket as AssetCategoryBucketParam) : [];
  const fundCategoryClauseAt = (n: number) => (fundCategoryValues.length ? `AND f.category = ANY($${n}::text[])` : "");
  if (rankingType === "PERFORMANCE") {
    const metricCode = FUND_RISK_METRIC_CODE[period];
    if (metricCode) {
      const rows = await prisma.$queryRawUnsafe<Array<{
        id: string; code: string | null; name: string; value: string; nav: string | null; nav_date: string | null; total: string;
      }>>(
        `WITH latest_metric AS (
           SELECT DISTINCT ON (fund_id) fund_id, value FROM fund_risk_metrics
            WHERE metric_code = $4 ORDER BY fund_id, as_of_date DESC
         ), ranked AS (
           SELECT f.id, f.code, f.name, lm.value, f.latest_nav, f.latest_nav_date,
                  COALESCE(sc.master_fund_id, f.id) AS portfolio,
                  ROW_NUMBER() OVER (
                    PARTITION BY COALESCE(sc.master_fund_id, f.id)
                    ORDER BY (f.id = fm.representative_fund_id) DESC NULLS LAST, lm.value ${sort} NULLS LAST
                  ) AS rn
             FROM funds f
             JOIN latest_metric lm ON lm.fund_id = f.id
             LEFT JOIN fund_share_classes sc ON sc.fund_id = f.id
             LEFT JOIN fund_master fm ON fm.id = sc.master_fund_id
            WHERE f.is_active = true AND f.name ~ $3 ${fundCategoryClauseAt(5)} ${CORE_FUND_FILTER_SQL} ${NAV_DISCLOSED_FILTER_SQL}
         )
         SELECT id, code, name, value::text AS value, latest_nav::text AS nav, latest_nav_date::text AS nav_date,
                COUNT(*) OVER ()::text AS total
           FROM ranked WHERE rn = 1
          ORDER BY ranked.value ${sort} LIMIT $1 OFFSET $2`,
        limit, offset, ZH, metricCode, ...(fundCategoryValues.length ? [fundCategoryValues] : []),
      );
      const total = rows.length ? Number(rows[0].total) : 0;
      return Response.json({
        assetType, rankingType, period, supported: true, total, page, limit, hasMore: offset + rows.length < total,
        results: rows.map((r) => ({
          id: r.id, code: r.code, name: r.name, metricValue: Number(r.value) * 100, metricDisplay: fmtPct(Number(r.value) * 100),
          price: r.nav !== null ? Number(r.nav) : null, priceDate: r.nav_date,
        })),
      }, { headers });
    }
    const column = FUND_PERIOD_COLUMN[period];
    if (!column) return unsupported(assetType, rankingType, page, limit, "UNSUPPORTED_PERIOD");
    const fundMinAgeInterval = PERIOD_MIN_AGE_INTERVAL[period];
    const fundMinAgeClause = fundMinAgeInterval
      ? `AND (f.inception_date IS NULL OR f.inception_date <= now() - interval '${fundMinAgeInterval}')`
      : "";
    // 2026-11-06（使用者核准定案，基金1Y/3Y/5Y數字對不上Yahoo奇摩根因修正）: 跟上面ETF同一類
    // 問題——排行中心原本直接讀 funds.return_1y 等直寫欄位，這份拷貝跟 fund_performances（
    // FUND_RETURNS_SYNC 真正逐日照抄Yahoo奇摩「績效表現」頁的來源表）完全沒有同步機制。VERIFIED
    // 抽查18480065(安聯台灣科技基金)：funds.return_1y停在10/22算出的228.62%，fund_performances
    // 當天(11/6)最新一列是89.14%，跟Yahoo奇摩股市當下頁面逐位數精確相符；funds.return_1y的
    // 228.62%完全對不上NAV歷史自己算出來的任何期間報酬，是另一條舊pipeline留下的壞值。改成跟
    // ETF一樣，直接取每檔fund_performances依date排序的最新一列，不再讀funds這份二手拷貝。
    const rows = await prisma.$queryRawUnsafe<Array<{
      id: string; code: string | null; name: string; value: string; nav: string | null; nav_date: string | null; perf_date: string | null; stale: boolean; total: string;
    }>>(
      // 2026-11-08（使用者核准，第38輪指令第一點修正；本輪再修正）: 排除pending_settle／
      // suspect_unsettled旗標為true的列——雅虎奇摩頁面淨值日期標籤跟績效數字沒同時更新造成的
      // 誤標資料，排行中心一律當作還沒有資料，不可拿來排序。但只排除還不夠：某檔基金最新一筆被
      // 標記後，會退回去用更舊、沒被標記的那一筆——這筆舊資料仍然可能跟別檔「當天就有正確新
      // 數字」的基金互相比較，大跌前的舊數字反而排到最前面（2026-11-08使用者回報的實際bug）。
      // 改成：先找出這批候選（rn=1、已代表各基金/多幣別分組的那一列）裡最新的基準日，基準日比
      // 最新基準日早超過一個營業日的一律 stale=true，沉到排序最後。
      `WITH latest_perf AS (
         SELECT DISTINCT ON (fund_id) fund_id, date, ${column} FROM fund_performances WHERE NOT pending_settle AND NOT suspect_unsettled ORDER BY fund_id, date DESC
       ), ranked AS (
         SELECT f.id, f.code, f.name, latest_perf.${column} AS value, f.latest_nav, f.latest_nav_date, latest_perf.date AS perf_date,
                COALESCE(sc.master_fund_id, f.id) AS portfolio,
                ROW_NUMBER() OVER (
                  PARTITION BY COALESCE(sc.master_fund_id, f.id)
                  ORDER BY (f.id = fm.representative_fund_id) DESC NULLS LAST, latest_perf.${column} ${sort} NULLS LAST
                ) AS rn
           FROM funds f
           JOIN latest_perf ON latest_perf.fund_id = f.id
           LEFT JOIN fund_share_classes sc ON sc.fund_id = f.id
           LEFT JOIN fund_master fm ON fm.id = sc.master_fund_id
          WHERE f.is_active = true AND latest_perf.${column} IS NOT NULL AND f.name ~ $3 ${fundCategoryClauseAt(4)} ${CORE_FUND_FILTER_SQL} ${NAV_DISCLOSED_FILTER_SQL} ${fundMinAgeClause}
       ), reps AS (
         SELECT id, code, name, value, latest_nav AS nav, latest_nav_date AS nav_date, perf_date FROM ranked WHERE rn = 1
       ), maxd AS (SELECT MAX(perf_date) AS d FROM reps)
       SELECT reps.id, reps.code, reps.name, reps.value::text AS value, reps.nav::text AS nav, reps.nav_date::text AS nav_date, reps.perf_date::text AS perf_date,
              (reps.perf_date < (SELECT CASE EXTRACT(ISODOW FROM maxd.d)::int WHEN 1 THEN maxd.d - 3 ELSE maxd.d - 1 END FROM maxd)) AS stale,
              COUNT(*) OVER ()::text AS total
         FROM reps, maxd
        ORDER BY stale ASC, reps.value ${sort} LIMIT $1 OFFSET $2`,
      limit, offset, ZH, ...(fundCategoryValues.length ? [fundCategoryValues] : []),
    );
    const total = rows.length ? Number(rows[0].total) : 0;
    return Response.json({
      assetType, rankingType, period, supported: true, total, page, limit, hasMore: offset + rows.length < total,
      results: rows.map((r) => ({
        id: r.id, code: r.code, name: r.name, metricValue: Number(r.value), metricDisplay: fmtPct(Number(r.value)), metricAsOfDate: r.perf_date,
        metricStale: r.stale, price: r.nav !== null ? Number(r.nav) : null, priceDate: r.nav_date,
      })),
    }, { headers });
  }
  if (rankingType === "MORNINGSTAR") {
    const rows = await prisma.$queryRawUnsafe<Array<{
      id: string; code: string | null; name: string; morningstar: number; nav: string | null; nav_date: string | null; total: string;
    }>>(
      `WITH ranked AS (
         SELECT f.id, f.code, f.name, f.morningstar, f.latest_nav, f.latest_nav_date,
                COALESCE(sc.master_fund_id, f.id) AS portfolio,
                ROW_NUMBER() OVER (
                  PARTITION BY COALESCE(sc.master_fund_id, f.id)
                  ORDER BY (f.id = fm.representative_fund_id) DESC NULLS LAST, f.morningstar DESC NULLS LAST
                ) AS rn
           FROM funds f
           LEFT JOIN fund_share_classes sc ON sc.fund_id = f.id
           LEFT JOIN fund_master fm ON fm.id = sc.master_fund_id
          WHERE f.is_active = true AND f.morningstar BETWEEN 1 AND 5 AND f.name ~ $3 ${CORE_FUND_FILTER_SQL}
       )
       SELECT id, code, name, morningstar, latest_nav::text AS nav, latest_nav_date::text AS nav_date,
              COUNT(*) OVER ()::text AS total
         FROM ranked WHERE rn = 1
        ORDER BY ranked.morningstar ${sort} LIMIT $1 OFFSET $2`,
      limit, offset, ZH,
    );
    const total = rows.length ? Number(rows[0].total) : 0;
    return Response.json({
      assetType, rankingType, supported: true, total, page, limit, hasMore: offset + rows.length < total,
      results: rows.map((r) => ({
        id: r.id, code: r.code, name: r.name, metricValue: r.morningstar, metricDisplay: fmtStars(r.morningstar),
        price: r.nav !== null ? Number(r.nav) : null, priceDate: r.nav_date,
      })),
    }, { headers });
  }
  if (rankingType === "DIVIDEND_YIELD") {
    // The offline Yahoo-direct fund-yield snapshot (Function 6's own source) currently maps only the
    // global-fund pool — it has zero overlap with the Chinese-named canonical Fund universe (verified:
    // 0 of 14,934 ranked rows have a Chinese name). Rather than surface an all-English list or silently
    // drop the zh gate, this dimension is honestly reported unsupported until the two pools are mapped.
    try {
      const snapshot = await readFundYieldSnapshot();
      const coreFundIds = await getCoreUniverseFundIds();
      const ranked = rankFundYields(snapshot.rows).filter((r) => new RegExp(ZH).test(r.name) && coreFundIds.has(r.shareClassId));
      if (ranked.length === 0) return unsupported(assetType, rankingType, page, limit, "NO_REAL_DATA_FOR_ZH_UNIVERSE");
      const slice = sort === "ASC" ? [...ranked].reverse() : ranked;
      const pageRows = slice.slice(offset, offset + limit);
      return Response.json({
        assetType, rankingType, supported: true, total: ranked.length, page, limit, hasMore: offset + pageRows.length < ranked.length,
        results: pageRows.map((r) => ({
          id: r.shareClassId, code: r.code, name: r.name, metricValue: r.yahooYield,
          metricDisplay: `${r.yahooYield!.toFixed(2)}%`, price: null, priceDate: null,
        })),
      }, { headers });
    } catch {
      return unsupported(assetType, rankingType, page, limit, "SNAPSHOT_UNAVAILABLE");
    }
  }
  if (rankingType === "AUM") return unsupported(assetType, rankingType, page, limit, "NO_REAL_DATA_FOR_ZH_UNIVERSE");
  return unsupported(assetType, rankingType, page, limit, "NO_REAL_DATA");
}

export async function OPTIONS() {
  return new Response(null, { status: 204, headers });
}
