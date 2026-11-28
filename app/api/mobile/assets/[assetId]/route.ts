import { prisma } from '@/lib/prisma';
import { errorResponse } from '@/lib/data-platform/web/errors';
import { getEtfDetail, getEtfHistory } from '@/lib/data-platform/web/etfService';
import { TRACKED_YUANTA_FUND_IDS } from '@/lib/etf-holdings-engine/adapters/yuantaTrackingDifference';
import { getFundDetail, type FundDetailRange } from '@/lib/data-platform/web/fundService';
import { getFxDetail, getFxHistory } from '@/lib/data-platform/web/fxService';
import { getIndexDetail, getIndexHistory } from '@/lib/data-platform/web/indexService';
import { getStockDetail, getStockHistory } from '@/lib/data-platform/web/stockService';
import { getGovernmentYieldDetail } from '@/lib/services/governmentYieldService';
import { WebDataError } from '@/lib/data-platform/web/errors';
import { getCommodityDetail, getCommodityHistory, isCoreCommodityRoot } from '@/lib/data-platform/web/commodityService';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const corsHeaders = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type, Authorization' };
export function OPTIONS() { return new Response(null, { status: 204, headers: corsHeaders }); }

const PERIOD_DAYS = { '1M': 31, '3M': 93, '6M': 186, '1Y': 366, '3Y': 1096, '5Y': 1827, '10Y': 3653, MAX: null } as const;
type Period = keyof typeof PERIOD_DAYS;
// 2026-10-23（使用者核准，台灣買不到的就不要放）: CRYPTO從這支API的可請求類型移除。
type AssetType = 'STOCK' | 'ETF' | 'FUND' | 'INDEX' | 'FX' | 'MACRO' | 'COMMODITY' | 'FIXED_INCOME' | 'DERIVATIVES';
type HistoryResponse = Awaited<ReturnType<typeof getStockHistory>> | Awaited<ReturnType<typeof getEtfHistory>> | Awaited<ReturnType<typeof getIndexHistory>> | Awaited<ReturnType<typeof getFxHistory>>;

const fromFor = (period: Period) => { const days = PERIOD_DAYS[period]; return days === null ? undefined : new Date(Date.now() - days * 86_400_000); };
const numberOrNull = (value: unknown) => value == null || !Number.isFinite(Number(value)) ? null : Number(value);
const sample = <T,>(rows: T[], limit = 240): T[] => rows.length <= limit ? rows : Array.from({ length: limit }, (_, index) => rows[Math.round(index * (rows.length - 1) / (limit - 1))]);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// FuturesContract.id is a Postgres uuid column -- comparing it against a non-UUID assetId throws a
// Prisma validation error instead of just finding no match, so the id branch is only included when
// assetId actually looks like a UUID.
const idOrSymbolFilter = (assetId: string) => (UUID_RE.test(assetId) ? [{ id: assetId }, { contractSymbol: assetId }] : [{ contractSymbol: assetId }]);
const meta = (asOfDate: Date | null, source: string | null, coverageStatus: 'FULL' | 'PARTIAL_CURRENT' | 'UNKNOWN' = 'FULL') => ({ asOfDate: asOfDate?.toISOString() ?? null, lastUpdated: asOfDate?.toISOString() ?? null, freshnessStatus: asOfDate ? 'CURRENT' as const : 'UNKNOWN' as const, source, coverageStatus });

async function marketDetail(assetId: string, assetType: 'COMMODITY') {
  // 2026-10-21（14點任務第3項）: market_master/market_data（這個函式原本唯一的資料來源）這條
  // 商品舊管線已經在2026-08-18停止更新。18個核心商品期貨已經有獨立、每天都在正常寫入的
  // Commodity Core Universe 資料（futures_root_market_observations / futures_technical_analytics），
  // 優先改用，查不到（市場尚未被該管線收錄）才fallback回原本的舊資料來源。
  if (assetType === 'COMMODITY' && isCoreCommodityRoot(assetId)) {
    const detail = await getCommodityDetail(assetId);
    if (detail) return { data: detail, meta: meta(detail.asOfDate ? new Date(detail.asOfDate) : null, detail.source), error: null };
  }
  const row = await prisma.marketMaster.findFirst({ where: { assetType, OR: [{ id: assetId }, { symbol: { equals: assetId, mode: 'insensitive' } }] } });
  if (!row) throw new Error(`${assetType} not found.`);
  const latest = await prisma.marketData.findFirst({ where: { symbol: row.symbol, type: assetType }, orderBy: { date: 'desc' } });
  const asOf = latest?.date ?? row.latestDate;
  return { data: { identity: { assetType, id: row.id, symbol: row.symbol, name: row.name, displayName: row.nameZh ?? row.name, currency: row.currency, market: row.exchange, country: row.country ?? row.region }, metrics: { priceOrNav: numberOrNull(latest?.close ?? row.latestClose), change: numberOrNull(latest?.changePts ?? row.latestChange), changePercent: numberOrNull(latest?.changePct ?? row.latestChangePct), currency: row.currency, asOfDate: asOf?.toISOString() ?? null }, liteMetrics: [{ key: 'category', label: 'Category', value: row.category }] }, meta: meta(asOf, latest?.source ?? row.provider), error: null };
}

async function macroDetail(assetId: string) {
  const row = await prisma.economicSeries.findFirst({ where: { OR: [{ id: assetId }, { seriesId: assetId }, { code: assetId }] }, include: { values: { orderBy: { date: 'desc' }, take: 1 } } });
  if (!row) throw new Error('MACRO series not found.');
  const latest = row.values[0];
  return { data: { identity: { assetType: 'MACRO' as const, id: row.id, symbol: row.seriesId, name: row.name, displayName: row.name, currency: null, market: row.provider, country: row.country }, metrics: { priceOrNav: numberOrNull(latest?.value), change: null, changePercent: null, currency: row.unit, asOfDate: latest?.date.toISOString() ?? null }, liteMetrics: [{ key: 'unit', label: 'Unit', value: row.unit }, { key: 'frequency', label: 'Frequency', value: row.frequency }, { key: 'category', label: 'Category', value: row.category }] }, meta: meta(latest?.date ?? null, row.source, latest ? 'FULL' : 'UNKNOWN'), error: null };
}

async function fixedIncomeDetail(assetId: string) {
  const detail = await getGovernmentYieldDetail(assetId);
  if (!detail) throw new Error('Fixed-income yield series not found.');
  const identity = detail.identity as Record<string, unknown>;
  const latest = identity.latest as Record<string, unknown> | undefined;
  const freshness = identity.freshness as Record<string, unknown> | undefined;
  const asOf = latest?.observationDate ? new Date(String(latest.observationDate)) : null;
  const value = numberOrNull(latest?.value);
  return { data: { identity: { assetType: 'FIXED_INCOME' as const, id: String(identity.canonicalId), symbol: String(identity.canonicalId), name: String(identity.officialName), displayName: String(identity.officialName), currency: String(identity.currency), market: String(identity.authority), country: String(identity.jurisdiction) }, metrics: { priceOrNav: value, change: null, changePercent: null, currency: String(latest?.unit ?? identity.unit), asOfDate: asOf?.toISOString() ?? null }, liteMetrics: [{ key: 'instrumentType', label: 'Instrument', value: String(identity.curveType) }, { key: 'tenor', label: 'Tenor', value: String(identity.tenor) }, { key: 'frequency', label: 'Frequency', value: String(identity.frequency) }, { key: 'authority', label: 'Authority', value: String(identity.authority) }] }, meta: meta(asOf, String(latest?.source ?? identity.officialSource), freshness?.state === 'CURRENT' ? 'FULL' : 'PARTIAL_CURRENT'), error: null };
}

async function derivativeDetail(assetId: string) {
  const future = await prisma.futuresContract.findFirst({ where: { OR: idOrSymbolFilter(assetId) }, include: { observations: { orderBy: { observedAt: 'desc' }, take: 2 } } });
  if (future) {
    const latest = future.observations[0];
    const previous = future.observations[1];
    const current = numberOrNull(latest?.settlement ?? latest?.close);
    const previousValue = numberOrNull(previous?.settlement ?? previous?.close);
    return { subtype: 'FUTURES' as const, data: { identity: { assetType: 'DERIVATIVES' as const, id: future.id, symbol: future.contractSymbol, name: future.contractSymbol, displayName: `${future.underlying} ${future.contractSymbol}`, currency: future.currency, market: future.exchange, country: null }, metrics: { priceOrNav: current, change: current != null && previousValue != null ? current - previousValue : null, changePercent: current != null && previousValue ? ((current / previousValue) - 1) * 100 : null, currency: future.currency, asOfDate: latest?.observedAt.toISOString() ?? null }, liteMetrics: [{ key: 'subtype', label: 'Derivative Type', value: 'FUTURES' }, { key: 'underlying', label: 'Underlying', value: future.underlying }, { key: 'expiry', label: 'Expiry', value: future.expiration?.toISOString().slice(0, 10) ?? null }, { key: 'volume', label: 'Volume', value: latest?.volume?.toString() ?? null }, { key: 'openInterest', label: 'Open Interest', value: latest?.openInterest?.toString() ?? null }] }, meta: meta(latest?.observedAt ?? null, latest?.source ?? future.source, latest ? 'FULL' : 'UNKNOWN'), error: null };
  }
  // Options decommissioned (option_contracts/option_observations being dropped) -- an old link to an
  // option contract id now resolves as NOT_FOUND, not an internal error.
  throw new WebDataError('NOT_FOUND', 'Derivative contract not found.');
}

// 2026-11-28（使用者核准，上架前必修：走勢圖期間按鈕沒有依商品實際最早資料日期停用）：只對
// 目前mobile走勢圖實際會用到的5種類型（STOCK/ETF/FUND/INDEX/FX）查「這個商品最早一筆價格/淨值
// 資料的日期」，用既有的「日期ASC排序取第一筆」取代MIN()聚合——跟各自history查詢同一套
// where/orderBy慣例，不是新建索引或新查詢路徑。其餘asset type（MACRO/COMMODITY/FIXED_INCOME/
// DERIVATIVES）暫不提供，回傳null——App端把null解讀為「不知道，不要停用任何按鈕」，不會比
// 現在的行為更差。查詢失敗（例如identity.id/symbol對不上預期欄位）同樣safe-fallback成null，
// 不讓這個附加功能影響既有detail API的穩定性。
async function earliestDataDate(assetType: AssetType, id: string, symbol: string): Promise<string | null> {
  try {
    if (assetType === 'STOCK') {
      const row = await prisma.stockHistory.findFirst({ where: { stockId: id }, orderBy: { date: 'asc' }, select: { date: true } });
      return row?.date.toISOString().slice(0, 10) ?? null;
    }
    if (assetType === 'ETF') {
      const row = await prisma.etfHistory.findFirst({ where: { etfId: id }, orderBy: { date: 'asc' }, select: { date: true } });
      return row?.date.toISOString().slice(0, 10) ?? null;
    }
    if (assetType === 'FUND') {
      const row = await prisma.fundHistory.findFirst({ where: { fundId: id }, orderBy: { date: 'asc' }, select: { date: true } });
      return row?.date.toISOString().slice(0, 10) ?? null;
    }
    if (assetType === 'INDEX') {
      const row = await prisma.globalIndexCandle.findFirst({ where: { indexId: id, interval: '1d' }, orderBy: { timestamp: 'asc' }, select: { timestamp: true } });
      return row?.timestamp.toISOString().slice(0, 10) ?? null;
    }
    if (assetType === 'FX') {
      const row = await prisma.fxCandle.findFirst({ where: { pairSymbol: symbol, interval: '1d' }, orderBy: { openTime: 'asc' }, select: { openTime: true } });
      return row?.openTime.toISOString().slice(0, 10) ?? null;
    }
  } catch {
    return null;
  }
  return null;
}

async function resolveDetail(assetId: string, assetType: AssetType, period: Period | null) {
  if (assetType === 'STOCK') return getStockDetail(assetId);
  if (assetType === 'ETF') {
    const response = await getEtfDetail(assetId);
    // 2026-10-21（14點任務第3項）: App端 EtfItem 型別把 dividendYield 當成最外層欄位讀
    // （src/detail/service.ts），但 getEtfDetail() 實際只把它放在 metrics.dividendYield 裡——
    // 導致所有ETF（不只00981D，0056高股息也一樣）在App detail頁的殖利率永遠讀不到值，
    // 即使資料庫裡的 etfs.dividend_yield 本身是對的。這裡補一份到最外層，跟FUND分支既有的
        // 攤平慣例一致，不動 getEtfDetail() 本身（web頁面等其他讀 metrics.dividendYield 的地方不受影響）。
    if (!response.data) return response;
    // 2026-10-31（使用者核准，跟網站app/etf/[code]/page.tsx同一套邏輯）: 追蹤差距只對
    // TRACKED_YUANTA_FUND_IDS名單內的ETF適用；名單內但這次沒資料要明確顯示「無資料」，不是
    // 整段消失；不在名單裡的ETF完全不帶這組liteMetrics。
    const code = response.data.identity.symbol;
    const isYuantaTracked = Object.values(TRACKED_YUANTA_FUND_IDS).includes(code);
    let trackingLiteMetrics: Array<{ key: string; label: string; value: string | number | null; unit?: string }> = [];
    if (isYuantaTracked) {
      // 2026-11-13（ChatGPT第三輪審查第1項，VERIFIED實測發現的新bug，非這次review要求的項目）:
      // 這裡原本用這支route的原始path參數assetId（App實際呼叫時是ETF代碼「0050」，不是UUID）
      // 直接當etf_id比對，但etf_tracking_difference.etf_id是UUID欄位——用代碼去比對UUID永遠查不到
      // 任何列，即使資料庫裡其實有當天的官方數字，也會一律顯示「無資料」。實測0050在資料庫裡
      // 11/11已有cumulative_pct=-1.43%的真實資料，但App這裡因為這個bug永遠顯示無資料。改成用
      // getEtfDetail()已經解析好的response.data.identity.id（真正的UUID）。
      const trackingRows = await prisma.$queryRawUnsafe<{ daily_pct: unknown; cumulative_pct: unknown; observation_date: Date }[]>(
        `SELECT daily_pct, cumulative_pct, observation_date FROM etf_tracking_difference WHERE etf_id = $1 AND source = 'YUANTA_OFFICIAL' ORDER BY observation_date DESC LIMIT 1`,
        response.data.identity.id,
      ).catch(() => []);
      const row = trackingRows[0];
      // 2026-11-13（ChatGPT審查第1項，使用者核實後更正）: 這兩格原本被誤以為是lib/data-platform/
      // web/trackingError.ts那個「驗收未通過、從未上線」的自算模組——使用者在畫面上實際看到後
      // 核實回報：真正資料源是這裡（etf_tracking_difference，source=YUANTA_OFFICIAL，元大投信
      // 官網原文照抄，不是本程式計算），跟網站版app/etf/[code]/page.tsx同一份資料。網站版本來就
      // 有標資料日期+來源，App版原本漏了——補齊到跟網站一致，不是隱藏（這是已驗證的官方數字，
      // 不是未驗證的自算數字，沒有理由隱藏）。
      const dateText = row?.observation_date ? row.observation_date.toISOString().slice(0, 10) : null;
      trackingLiteMetrics = [
        { key: 'trackingDiffDaily', label: '追蹤差距（日）', value: row?.daily_pct != null ? Number(row.daily_pct) : '無資料', unit: row?.daily_pct != null ? '%' : undefined },
        { key: 'trackingDiffCumulative', label: '追蹤差距（累計）', value: row?.cumulative_pct != null ? Number(row.cumulative_pct) : '無資料', unit: row?.cumulative_pct != null ? '%' : undefined },
        // 2026-11-13（ChatGPT第三輪審查第1項）: 補上「累計」的計算期間——跟網站版app/etf/[code]/
        // page.tsx同一條規則，元大官網的lsdeviation是每年初重新起算，不是自成立日累計。
        ...(dateText ? [{ key: 'trackingDiffBasis', label: '追蹤差距資料說明', value: `資料日期 ${dateText} · 累計計算期間：${row!.observation_date.getUTCFullYear()}-01-01 至 ${dateText}（每年初重新起算）· 來源：元大投信官網公布數字（非本程式計算）` }] : []),
      ];
    }
    // 2026-11-13（使用者核准定案，每日健康報告第1項）: 跟dividendYield同一個攤平慣例，把
    // inceptionDate/tradingNotStarted也拉到最外層給App直接讀，不用再deep讀metrics。
    return { ...response, data: { ...response.data, dividendYield: response.data.metrics.dividendYield, inceptionDate: response.data.metrics.inceptionDate ?? null, tradingNotStarted: response.data.metrics.tradingNotStarted ?? false, liteMetrics: trackingLiteMetrics } };
  }
  if (assetType === 'INDEX') return getIndexDetail(assetId);
  if (assetType === 'FX') return getFxDetail(assetId);
  if (assetType === 'MACRO') return macroDetail(assetId);
  if (assetType === 'FIXED_INCOME') return fixedIncomeDetail(assetId);
  if (assetType === 'DERIVATIVES') return derivativeDetail(assetId);
  if (assetType === 'COMMODITY') return marketDetail(assetId, assetType);
  const range: FundDetailRange = period ?? '1Y';
  const response = await getFundDetail(assetId, 0, range);
  const data = response.data!;
  const validHistory = data.history.data.filter((point): point is { date: string; nav: number } => point.nav !== null && Number.isFinite(point.nav));
  const latestNav = data.nav.data.value;
  const navDate = data.nav.data.date ? Date.parse(data.nav.data.date) : Number.POSITIVE_INFINITY;
  const previousNav = validHistory.filter((point) => Date.parse(point.date) < navDate).at(-1)?.nav ?? null;
  const change = latestNav !== null && previousNav !== null ? latestNav - previousNav : null;
  const changePercent = change !== null && previousNav !== null && previousNav !== 0 ? (change / previousNav) * 100 : null;
  const perf = data.performance.data;
  // 2026-10-21（使用者核准）: round-5/6 的 web/列表頁已經用 data.nav.coverage === "SOURCE_PENDING"
  // 區分「核准銷售但官方從未申報過淨值」跟「以前報過、現在只是舊資料」——這個 mobile detail
  // endpoint 之前完全沒有帶出 coverage，只給扁平化的數值欄位，所以 App 那邊永遠看不到這個區分。
  // 純附加欄位，不改其他既有欄位格式。
  const navPending = data.nav.coverage === 'SOURCE_PENDING';
  // 2026-11-07（使用者核准定案，「淨值未公開」）: 跟網站app/funds/[id]/page.tsx同一個判斷結果
  // （data.nav.coverage === 'NAV_NOT_DISCLOSED'，見fundService.ts/navDisclosure.ts），這裡只是
  // 原樣轉傳成App端扁平欄位的慣例，給App之後要顯示「淨值未公開」文字時用；純附加欄位（舊版App
  // 直接忽略不認得的欄位，不影響現有行為）。navPending（上面，從未申報過）是這個的子集。
  const navDisclosed = data.nav.coverage !== 'NAV_NOT_DISCLOSED';
  // 2026-10-31（使用者核准，淨值過期標示）: App 端跟網頁用同一道7天門檻，純附加欄位，不改其他
  // 既有欄位格式（跟上面的 navPending 同一慣例）。
  const navAgeDays = data.nav.data.date ? Math.floor((Date.now() - Date.parse(data.nav.data.date)) / 86_400_000) : null;
  const navDelayed = navAgeDays !== null && navAgeDays > 7;
  // 2026-10-31（使用者核准）: SITCA月申報的規模/受益人數/申購贖回、當月實際費用占淨資產比率
  // （非公開說明書年費率，標示務必帶上年月，不可換算年化）——跟網站 app/funds/[id]/page.tsx
  // 同一批資料，用同一套 liteMetrics 泛型管道帶給 App，App 端不需要另外改程式碼就能顯示。
  const monthlyDisclosure = data.monthlyDisclosure.data;
  const ym = monthlyDisclosure.yearMonth;
  // 2026-10-31（VERIFIED，自己造成的bug修正，跟網站app/funds/[id]/page.tsx同一個bug）:
  // year_month實際存的是"YYYY-MM"（含dash），不是"YYYYMM"。
  const ymZh = ym && /^\d{4}-\d{2}$/.test(ym) ? `${ym.slice(0, 4)} 年 ${ym.slice(5, 7)} 月` : null;
  // 2026-11-10（上架前審查第6項，使用者核准）: 原本這組liteMetrics的label是英文（Company/Fund
  // Category等），畫面全中文規則下要翻成中文；company/category等類別型欄位原本是null就整列消失，
  // 改成缺資料時固定顯示「未提供」字串，不讓使用者誤以為沒有這個欄位。基金規模原本是台幣原始金額
  // （元），改成億元顯示（除以1億，四捨五入到小數點後2位）。
  const orNotProvided = (v: string | null | undefined) => v ?? '未提供';
  return { data: { identity: data.identity, metrics: { priceOrNav: latestNav, change, changePercent, currency: data.nav.data.currency, asOfDate: data.nav.data.date, navPending, navDisclosed, navDelayed, navAgeDays, performance1M: perf.return1M, performance3M: perf.return3M, performance1Y: perf.return1Y, performanceAsOfDate: data.performance.provenance.asOfDate, dividendYield: data.dividendYield }, liteMetrics: [{ key: 'company', label: '投信公司', value: orNotProvided(data.company) }, { key: 'category', label: '類別', value: orNotProvided(data.category) }, { key: 'fundCategory', label: '基金類型', value: orNotProvided(data.fundCategory) }, { key: 'fundSubcategory', label: '基金子類型', value: orNotProvided(data.fundSubcategory) }, { key: 'assetClass', label: '資產類別', value: orNotProvided(data.assetClass) }, { key: 'fee', label: '費用率', value: data.feesTerms.data[0]?.ter ?? data.feesTerms.data[0]?.ongoingCharges ?? data.feesTerms.data[0]?.managementFee ?? null, unit: '%' }, { key: 'return6M', label: '6個月報酬', value: perf.return6M, unit: '%' }, { key: 'returnYtd', label: '今年以來報酬', value: perf.returnYtd, unit: '%' }, { key: 'return3YAnnualized', label: '3年報酬（年化）', value: perf.return3YAnnualized, unit: '%' }, { key: 'return5YAnnualized', label: '5年報酬（年化）', value: perf.return5YAnnualized, unit: '%' }, ...(ymZh ? [
    { key: 'sitcaAum', label: `基金規模（${ymZh}，來源：SITCA）`, value: monthlyDisclosure.aumTwd != null ? Math.round((monthlyDisclosure.aumTwd / 1e8) * 100) / 100 : null, unit: '億元' },
    { key: 'sitcaHolders', label: `受益人數（${ymZh}，來源：SITCA）`, value: monthlyDisclosure.totalHolders },
    { key: 'sitcaSubscription', label: `本月申購總金額（${ymZh}，來源：SITCA）`, value: monthlyDisclosure.subscriptionTwd, unit: '元' },
    { key: 'sitcaRedemption', label: `本月買回總金額（${ymZh}，來源：SITCA）`, value: monthlyDisclosure.redemptionTwd, unit: '元' },
    { key: 'sitcaMgmtFeePct', label: `${ymZh}實際經理費（占淨資產，來源：SITCA，非年費率）`, value: monthlyDisclosure.mgmtFeePct, unit: '%' },
    { key: 'sitcaTotalFeePct', label: `${ymZh}實際合計費用（占淨資產，來源：SITCA，非年費率）`, value: monthlyDisclosure.totalFeePct, unit: '%' },
  ] : []), ...(data.feeRateProspectus.data.mgmtFeeRateText || data.feeRateProspectus.data.custodianFeeRateText ? [
    // 2026-11-04：公開說明書「年」費率條文原文，跟上面SITCA「當月實際經理費（占淨資產）」是不同
    // 指標，不可互相取代——同網站版本（app/funds/[id]/page.tsx）同一套區分方式，App端也要分開
    // 標示清楚。
    { key: 'prospectusMgmtFeeRate', label: '經理費率（年，公開說明書）', value: data.feeRateProspectus.data.mgmtFeeRateText },
    { key: 'prospectusCustodianFeeRate', label: '保管費率（年，公開說明書）', value: data.feeRateProspectus.data.custodianFeeRateText },
  ] : [])] }, meta: response.meta, error: response.error };
}

async function pagedHistory(assetType: Extract<AssetType, 'STOCK' | 'ETF' | 'INDEX' | 'FX'>, symbol: string, period: Period) {
  const rows: Array<Record<string, unknown>> = [];
  let cursor: string | undefined;
  let response: HistoryResponse | null = null;
  for (let page = 0; page < 25; page += 1) {
    const query = { from: fromFor(period), cursor, pageSize: 200 };
    response = assetType === 'STOCK' ? await getStockHistory(symbol, query) : assetType === 'ETF' ? await getEtfHistory(symbol, query) : assetType === 'INDEX' ? await getIndexHistory(symbol, query) : await getFxHistory(symbol, query);
    rows.push(...((response.data ?? []) as Array<Record<string, unknown>>));
    cursor = response.pagination?.nextCursor ?? undefined;
    if (!cursor) break;
  }
  const value = (row: Record<string, unknown>) => assetType === 'STOCK' ? row.adjustedClose ?? row.close : assetType === 'ETF' ? row.adjustedClose ?? row.close ?? row.price ?? row.nav : row.close;
  return { points: sample(rows.map((row) => ({
    date: String(row.date ?? row.timestamp),
    value: Number(value(row)),
    ...(assetType === 'STOCK' ? {
      open: numberOrNull(row.open),
      high: numberOrNull(row.high),
      low: numberOrNull(row.low),
      close: numberOrNull(row.close),
      volume: numberOrNull(row.volume),
    } : assetType === 'ETF' ? { open: numberOrNull(row.open), high: numberOrNull(row.high), low: numberOrNull(row.low), close: numberOrNull(row.close), adjustedClose: numberOrNull(row.adjustedClose), volume: numberOrNull(row.volume) } : {}),
  })).filter((row) => Number.isFinite(row.value)).toReversed()), meta: response?.meta };
}

async function directHistory(assetId: string, assetType: 'MACRO' | 'COMMODITY' | 'FIXED_INCOME' | 'DERIVATIVES', period: Period) {
  const from = fromFor(period);
  if (assetType === 'FIXED_INCOME') {
    const detail = await getGovernmentYieldDetail(assetId);
    if (!detail) throw new Error('Fixed-income yield series not found.');
    const history = detail.history as { rows?: Array<Record<string, unknown>> };
    const rows = (history.rows ?? []).filter((row) => !from || new Date(String(row.observationDate)) >= from);
    const points = sample(rows.map((row) => ({ date: String(row.observationDate), value: Number(row.value) })).filter((row) => Number.isFinite(row.value)));
    const latestDate = points.at(-1)?.date ? new Date(points.at(-1)!.date) : null;
    return { points, meta: meta(latestDate, String((detail.identity as Record<string, unknown>).officialSource), points.length ? 'FULL' : 'UNKNOWN') };
  }
  if (assetType === 'DERIVATIVES') {
    const future = await prisma.futuresContract.findFirst({ where: { OR: idOrSymbolFilter(assetId) } });
    if (future) {
      const rows = await prisma.futuresObservation.findMany({ where: { contractId: future.id, ...(from ? { observedAt: { gte: from } } : {}), OR: [{ settlement: { not: null } }, { close: { not: null } }] }, orderBy: { observedAt: 'asc' }, take: 5000 });
      return { points: sample(rows.map((row) => ({ date: row.observedAt.toISOString(), value: Number(row.settlement ?? row.close) }))), meta: meta(rows.at(-1)?.observedAt ?? null, rows.at(-1)?.source ?? future.source, rows.length ? 'FULL' : 'UNKNOWN') };
    }
    // Options decommissioned -- an old link to an option contract id now resolves as NOT_FOUND.
    throw new WebDataError('NOT_FOUND', 'Derivative contract not found.');
  }
  if (assetType === 'MACRO') {
    const series = await prisma.economicSeries.findFirst({ where: { OR: [{ id: assetId }, { seriesId: assetId }, { code: assetId }] } });
    if (!series) throw new Error('MACRO series not found.');
    const rows = await prisma.economicValue.findMany({ where: { seriesId: series.id, value: { not: null }, ...(from ? { date: { gte: from } } : {}) }, orderBy: { date: 'asc' }, take: 5000 });
    return { points: sample(rows.map((row) => ({ date: row.date.toISOString(), value: Number(row.value) }))), meta: meta(rows.at(-1)?.date ?? null, series.source) };
  }
  // 見 marketDetail() 同一段說明：18個核心商品期貨改走還在正常更新的 Commodity Core Universe。
  if (assetType === 'COMMODITY' && isCoreCommodityRoot(assetId)) {
    const history = await getCommodityHistory(assetId, from ?? null);
    if (history) return { points: sample(history.points), meta: meta(history.latestDate, history.source) };
  }
  const master = await prisma.marketMaster.findFirst({ where: { assetType, OR: [{ id: assetId }, { symbol: { equals: assetId, mode: 'insensitive' } }] } });
  if (!master) throw new Error(`${assetType} not found.`);
  const rows = await prisma.marketData.findMany({ where: { symbol: master.symbol, type: assetType, ...(from ? { date: { gte: from } } : {}) }, orderBy: { date: 'asc' }, take: 5000 });
  return { points: sample(rows.map((row) => ({ date: row.date.toISOString(), value: Number(row.close) }))), meta: meta(rows.at(-1)?.date ?? null, rows.at(-1)?.source ?? master.provider) };
}

export async function GET(request: Request, context: RouteContext<'/api/mobile/assets/[assetId]'>) {
  try {
    const { assetId } = await context.params;
    const params = new URL(request.url).searchParams;
    const requestedType = params.get('type')?.toUpperCase() as AssetType;
    if (!['STOCK', 'ETF', 'FUND', 'INDEX', 'FX', 'MACRO', 'COMMODITY', 'FIXED_INCOME', 'DERIVATIVES'].includes(requestedType)) throw new Error('Unsupported asset type.');
    const periodValue = params.get('period')?.toUpperCase();
    const period = periodValue && periodValue in PERIOD_DAYS ? periodValue as Period : null;
    const id = decodeURIComponent(assetId);
    const detail = await resolveDetail(id, requestedType, period);
    if (!period) {
      if (detail.data && ['STOCK', 'ETF', 'FUND', 'INDEX', 'FX'].includes(requestedType)) {
        const earliest = await earliestDataDate(requestedType, detail.data.identity.id, detail.data.identity.symbol);
        (detail.data as { earliestDataDate?: string | null }).earliestDataDate = earliest;
      }
      return Response.json(detail, { headers: { ...corsHeaders, 'Cache-Control': 'private, max-age=30' } });
    }
    if (requestedType === 'FUND') {
      const fund = await getFundDetail(id, 0, period);
      const points = fund.data!.history.data.map((row) => ({ date: row.date, value: Number(row.nav) })).filter((row) => Number.isFinite(row.value));
      return Response.json({ data: { period, points }, meta: fund.meta, error: null }, { headers: { ...corsHeaders, 'Cache-Control': 'private, max-age=30' } });
    }
    const symbol = detail.data!.identity.symbol;
    const history = requestedType === 'MACRO' || requestedType === 'COMMODITY' || requestedType === 'FIXED_INCOME' || requestedType === 'DERIVATIVES' ? await directHistory(id, requestedType, period) : await pagedHistory(requestedType, symbol, period);
    return Response.json({ data: { period, points: history.points }, meta: history.meta ?? detail.meta, error: null }, { headers: { ...corsHeaders, 'Cache-Control': 'private, max-age=30' } });
  } catch (error) {
    const result = errorResponse(error);
    return Response.json(result.body, { status: result.status, headers: corsHeaders });
  }
}
