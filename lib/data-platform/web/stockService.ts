import { prisma } from "../../prisma.ts";
import { WebDataError } from "./errors.ts";
import { freshnessStatus, twAwareFreshnessStatus } from "./freshness.ts";
import { normalizePagination, paginationMeta } from "./pagination.ts";
import { buildProvenance } from "./provenance.ts";
import { isoOrNull, numberOrNull, type CanonicalIdentity, type HistoryQuery, type ListQuery, type ServiceResponse, type SummaryMetrics } from "./types.ts";
import { splitAdjustmentFor } from "../knownSplitEvents.ts";

function identity(row: { id: string; ticker: string; yahooSymbol: string; companyName: string; companyNameZh: string | null; currency: string; exchange: string; country: string }): CanonicalIdentity {
  return { assetType: "STOCK", id: row.id, symbol: row.yahooSymbol || row.ticker, name: row.companyName, displayName: row.companyNameZh ?? row.companyName, currency: row.currency, market: row.exchange, country: row.country };
}

// 2026-11-11 使用者回報核實：輝達(NVDA)走勢圖只有3個月資料、數值在37-53區間，現價卻是168.89。
// 查到真正原因——跟0050持股異動bug是同一類問題的另一種形式：ticker欄位在`stocks`表裡對同一間
// 公司在不同國家/交易所的掛牌完全不是唯一的（NVDA同時有美股NASDAQ本身、加拿大NEO/多倫多、
// 瑞士EBS四筆獨立的stocks列，ticker都是"NVDA"）。原本用`WHERE ticker=$1`（不分國家/交易所）
// 查到哪筆算哪筆，沒有ORDER BY保證兩次查詢（詳情頁 vs 走勢圖，各自獨立下SQL）選到同一筆——這天
// 詳情頁剛好選到美股真正的NASDAQ那筆（價格正確），走勢圖那支查詢剛好選到加拿大NEO那筆（只有
// 2026-07-31起的資料、價格量級完全不同）。VERIFIED：抽查AAPL/TSLA/JPM等50大美股樣本，45/50
// 檔都有同樣的跨國同ticker重複列，不是NVDA特例。
// 修法：當查詢關鍵字本身不帶交易所後綴（例如直接查"NVDA"而不是"NVDA.NE"）時，一律優先挑
// yahoo_symbol本身也沒有後綴的那一筆——這是Yahoo自己的命名慣例（本地主要掛牌的yahoo_symbol
// 不帶後綴，所有海外次要掛牌一律帶後綴），不是我們自創的規則，也不是排除海外上市的意思：使用者
// 如果查的關鍵字「本身就帶後綴」（例如直接查"NVDA.NE"），原樣比對、不會被這個優先序蓋掉。
async function resolveStockId(key: string): Promise<string | null> {
  const hasSuffix = key.includes(".");
  const rows = await prisma.$queryRawUnsafe<Array<{ id: string }>>(
    `SELECT id FROM stocks
      WHERE id::text = $1 OR lower(yahoo_symbol) = lower($1) OR lower(ticker) = lower($1)
      ORDER BY
        (lower(yahoo_symbol) = lower($1)) DESC,
        ${hasSuffix ? "(1 = 0)" : "(yahoo_symbol !~ '\\.')"} DESC,
        is_active DESC
      LIMIT 1`,
    key,
  );
  return rows[0]?.id ?? null;
}

const US_EXCHANGES_FOR_SELF_COMPUTE = ["NASDAQ", "NYSE", "NYQ", "NMS", "NCM", "NGM"];
const TW_EXCHANGES_FOR_SELF_COMPUTE = ["TWSE", "TPEx", "TPEX"];

// 2026-11-11（使用者更正定案，美股先行）+2026-11-12（使用者再次核准，台股雅虎財經香港站持續
// 被擋、改成跟美股同一套做法）: 52週區間/市值不再抄外部網站，改成完全自己算：
// 52週區間＝我們自己資料庫stock_history最近一年（以資料庫實際最新一筆日期為準，不是以「今天」
// 為準）的收盤最高/最低；不足一年的誠實顯示實際涵蓋的起訖日，不假裝是「52週」。市場不分美股/
// 台股，邏輯完全一樣。
// 市值＝serve時的最新收盤價 × stock_yahoo_hk_profile.shares_outstanding——美股來源是CMoney
// （跟中文公司簡介同一次HTTP GET一起抓，見stockUsCompanyProfile.ts）；台股來源是證交所/櫃買
// 中心官方開放資料t187ap03_L/t187ap03_O的「已發行普通股數」/「IssueShares」欄位（見
// twOfficialSharesOutstanding.ts，一次HTTP請求拿全市場，不是逐檔抓，沒有被擋的問題）。兩者
// 都不再對外發任何「逐檔」HTTP請求，serve時現算，永遠跟資料庫本身一樣新。
async function computeSelfRange(stockId: string): Promise<{ low: number; high: number; fromDate: string; toDate: string; isFullYear: boolean } | null> {
  const rows = await prisma.$queryRawUnsafe<Array<{ low: string | null; high: string | null; from_date: string | null; to_date: string | null }>>(
    `WITH latest AS (SELECT MAX(date) d FROM stock_history WHERE stock_id = $1)
     SELECT MIN(h.close)::text low, MAX(h.close)::text high, MIN(h.date)::text from_date, MAX(h.date)::text to_date
       FROM stock_history h, latest
      WHERE h.stock_id = $1 AND h.date >= latest.d - INTERVAL '365 days'`,
    stockId,
  );
  const r = rows[0];
  if (!r || r.low == null || r.high == null || !r.from_date || !r.to_date) return null;
  const spanDays = (new Date(r.to_date).getTime() - new Date(r.from_date).getTime()) / 86_400_000;
  return { low: Number(r.low), high: Number(r.high), fromDate: r.from_date.slice(0, 10), toDate: r.to_date.slice(0, 10), isFullYear: spanDays >= 360 };
}

function formatMarketCapZh(value: number, currency: string): string {
  const curLabel = currency === "USD" ? "美元" : currency === "TWD" ? "元" : currency;
  const trillion = value / 1_000_000_000_000;
  if (Math.abs(trillion) >= 1) return `${trillion.toFixed(2)}兆${curLabel}`;
  const billion = value / 100_000_000;
  return `${billion.toFixed(2)}億${curLabel}`;
}

function metrics(row: { latestClose: unknown; latestDate: Date | null; currency: string }): SummaryMetrics {
  return { priceOrNav: numberOrNull(row.latestClose), change: null, changePercent: null, currency: row.currency, asOfDate: isoOrNull(row.latestDate), performance1M: null, performance3M: null, performance1Y: null, dividendYield: null };
}

export async function getStockList(query: ListQuery = {}): Promise<ServiceResponse<Array<{ identity: CanonicalIdentity; metrics: SummaryMetrics }>>> {
  const { page, pageSize, skip } = normalizePagination(query.page, query.pageSize);
  const term = query.query?.trim();
  const where = { isActive: true, status: { not: "SUSPENDED" as const }, ...(term ? { OR: [{ ticker: { contains: term, mode: "insensitive" as const } }, { yahooSymbol: { contains: term, mode: "insensitive" as const } }, { companyName: { contains: term, mode: "insensitive" as const } }, { companyNameZh: { contains: term, mode: "insensitive" as const } }] } : {}) };
  // 2026-11-28（使用者驗收回報：搜尋單字母美股代號如「F」查不到福特，全是碰巧含"f"子字串的
  // 其他商品）: 原本ORDER BY只有ticker/exchange字母序，完全沒有「代號完全相符」優先——Ford
  // 的ticker剛好是純英文字母"F"，但全球有大量數字代號股票（中港韓常見）公司名稱含"f"也符合
  // 這個子字串條件，數字字典序排在英文字母前面，50筆的pageSize還沒排到"F"就被擠掉了，連後面
  // searchService.ts自己那層更完整的rank()排序都看不到這筆資料（候選一開始就沒抓進來）。
  // 改用raw SQL在資料庫這一層就先判斷「代號完全相符」排最前面，不是只靠後面那層救，兩層一起
  // 才能真正保證Ford這種案例排得到前面。
  const total = await prisma.stock.count({ where });
  let rows: Array<{ id: string; ticker: string; yahooSymbol: string; companyName: string; companyNameZh: string | null; currency: string; exchange: string; country: string; latestClose: unknown; latestDate: Date | null; updatedAt: Date }>;
  if (term) {
    const raw = await prisma.$queryRawUnsafe<Array<{
      id: string; ticker: string; yahoo_symbol: string; company_name: string; company_name_zh: string | null;
      currency: string; exchange: string; country: string; latest_close: string | null; latest_date: Date | null; updated_at: Date;
    }>>(
      `SELECT id, ticker, yahoo_symbol, company_name, company_name_zh, currency, exchange, country, latest_close::text, latest_date, updated_at
         FROM stocks
        WHERE is_active = true AND status <> 'SUSPENDED'
          AND (ticker ILIKE '%' || $1 || '%' OR yahoo_symbol ILIKE '%' || $1 || '%' OR company_name ILIKE '%' || $1 || '%' OR company_name_zh ILIKE '%' || $1 || '%')
        ORDER BY
          (lower(ticker) = lower($1)) DESC,
          (lower(yahoo_symbol) = lower($1)) DESC,
          ticker ASC, exchange ASC
        LIMIT $2 OFFSET $3`,
      term, pageSize, skip,
    );
    rows = raw.map((r) => ({
      id: r.id, ticker: r.ticker, yahooSymbol: r.yahoo_symbol, companyName: r.company_name, companyNameZh: r.company_name_zh,
      currency: r.currency, exchange: r.exchange, country: r.country,
      latestClose: r.latest_close, latestDate: r.latest_date, updatedAt: r.updated_at,
    }));
  } else {
    rows = await prisma.stock.findMany({ where, skip, take: pageSize, orderBy: [{ ticker: "asc" }, { exchange: "asc" }], select: { id: true, ticker: true, yahooSymbol: true, companyName: true, companyNameZh: true, currency: true, exchange: true, country: true, latestClose: true, latestDate: true, updatedAt: true } });
  }
  const latest = rows.reduce<Date | null>((value, row) => !value || (row.latestDate && row.latestDate > value) ? row.latestDate : value, null);
  const updated = rows.reduce<Date | null>((value, row) => !value || row.updatedAt > value ? row.updatedAt : value, null);
  const provenance = buildProvenance({ asOfDate: latest, lastUpdated: updated });
  return { data: rows.map((row) => ({ identity: identity(row), metrics: metrics(row) })), meta: { asOfDate: provenance.asOfDate, lastUpdated: provenance.lastUpdated, freshnessStatus: freshnessStatus(latest, "MARKET_DAY"), source: null, provenance, coverageStatus: "FULL" }, pagination: paginationMeta(page, pageSize, total), error: null };
}

export const searchStocks = (query: string, options: Omit<ListQuery, "query"> = {}) => getStockList({ ...options, query });

type StockLiteMetric = { key: string; label: string; value: number | string | null; unit?: string };

// 2026-11-08（使用者第36輪指令第四點第二項核准）: 財務數字原本把資料庫內部的單位代碼
// （"TWD_THOUSANDS"／"RATIO"／"TWD_PER_SHARE"這種程式內部字串）直接當unit顯示給使用者，
// 變成「2,404,483,690 TWD_THOUSANDS」這種畫面——改成依照每個欄位實際的內部單位，換算成
// 一般人看得懂的格式（億/兆元、「X 元」、「本益比 X 倍」、「X.XX%」），單位文字直接寫進
// value字串裡，不再透過unit欄位讓前端自己組字串，避免再次外洩任何內部代碼。
function formatTwdAmount(raw: number, unit: string): string {
  // TWD_THOUSANDS=資料庫存的是「千元」；已知其他單位一律視為已經是「元」。
  const yuan = unit === "TWD_THOUSANDS" ? raw * 1000 : raw;
  const trillion = yuan / 1_000_000_000_000;
  if (Math.abs(trillion) >= 1) return `${trillion.toFixed(2)}兆元`;
  const billion = yuan / 100_000_000;
  return `${billion.toFixed(2)}億元`;
}
// 2026-11-08（使用者核准，第37輪指令第二點期別標錯修正）: 原本不管metric實際性質，一律用
// periodEnd的月份硬猜「第幾季」——VERIFIED stock_financial_facts其實有fiscal_period欄位
// 直接記載每筆事實的真實期別語意（"Q1_YTD"／"Q2_YTD"／"Q3_YTD"＝累計至當季、"FY"＝全年度、
// "trailing:TTM"＝近四季合計、"MONTH:11507"＝月營收），雅虎每日比率快照（本益比/毛利率等）
// fiscal_period是null（它們根本沒有財報期別，period_end只是抓取當天）——改成照這欄位實際
// 語意標示，fiscal_period為null時改標「資料日期」而不是瞎猜的季別（第四季還沒結束卻顯示
// 「第4季」這種矛盾就是從這裡來的）。
function periodLabelFor(periodEnd: Date, fiscalPeriod: string | null): string {
  // 存進資料庫的 periodEnd 常常是UTC午夜（=台北時間還沒跨到下一天），統一先轉台北時區
  // 再判斷季別，避免季底日期算錯一季。
  const taipei = new Date(periodEnd.getTime() + 8 * 60 * 60 * 1000);
  const y = taipei.getUTCFullYear();
  if (!fiscalPeriod) return `資料日期 ${taipei.toISOString().slice(0, 10)}`;
  if (fiscalPeriod === "FY" || fiscalPeriod === "annual" || fiscalPeriod === "annual:12M") return `${y}年全年度`;
  if (fiscalPeriod === "Q1_YTD") return `${y}年第1季`;
  if (fiscalPeriod === "Q2_YTD") return `${y}年上半年累計`;
  if (fiscalPeriod === "Q3_YTD") return `${y}年前三季累計`;
  if (fiscalPeriod === "trailing:TTM") return "近四季合計";
  if (fiscalPeriod.startsWith("quarterly")) {
    const q = Math.ceil((taipei.getUTCMonth() + 1) / 3);
    return `${y}年第${q}季單季`;
  }
  if (fiscalPeriod.startsWith("MONTH:")) {
    const code = fiscalPeriod.slice(6);
    const rocYear = Number(code.slice(0, 3));
    const month = Number(code.slice(3));
    if (Number.isFinite(rocYear) && Number.isFinite(month)) return `${rocYear + 1911}年${month}月（月營收）`;
  }
  return `${y}年`;
}
type FactFormat = "AMOUNT" | "PER_SHARE" | "PE_MULTIPLE" | "PERCENT" | "COUNT";
// 2026-11-08（使用者回報第34輪第4點，VERIFIED）: 查production DB確認台積電(2330.TW)
// stock_financial_facts 其實有完整當季財報與Yahoo比率資料，但實際寫入的 metric 欄位名稱是
// "financial.revenue"／"valuation.pe"／"yahoo_fundamentals.pe" 這種有前綴的新格式，這份
// labels 字典卻還停在舊的無前綴格式（"revenue"／"valuation.pe.ttm.point_in_time"），兩邊對不上，
// 查詢回傳的200筆事實全部在這裡被悄悄濾掉——基本面分頁、估值摘要一直是空的不是資料庫沒資料，
// 是這份對照表沒跟上欄位改名。保留舊格式 key 以防其他還沒遷移的股票，新增實際在用的新格式 key。
const latestFacts = (facts: Array<{ metric: string; value: unknown; unit: string; currency: string | null; periodEnd: Date; fiscalPeriod: string | null }>): StockLiteMetric[] => {
  const seen = new Set<string>();
  const labels: Record<string, { key: string; label: string; format: FactFormat }> = {
    revenue: { key: "revenue", label: "營收", format: "AMOUNT" }, basic_eps: { key: "eps", label: "每股盈餘", format: "PER_SHARE" }, diluted_eps: { key: "dilutedEps", label: "稀釋每股盈餘", format: "PER_SHARE" }, gross_profit: { key: "grossProfit", label: "毛利", format: "AMOUNT" }, operating_income: { key: "operatingIncome", label: "營業利益", format: "AMOUNT" }, net_income: { key: "netIncome", label: "淨利", format: "AMOUNT" }, total_assets: { key: "totalAssets", label: "總資產", format: "AMOUNT" }, total_liabilities: { key: "totalLiabilities", label: "總負債", format: "AMOUNT" }, shareholders_equity: { key: "shareholdersEquity", label: "股東權益", format: "AMOUNT" }, cash_and_cash_equivalents: { key: "cash", label: "現金及約當現金", format: "AMOUNT" }, operating_cash_flow: { key: "operatingCashFlow", label: "營業現金流", format: "AMOUNT" }, investing_cash_flow: { key: "investingCashFlow", label: "投資現金流", format: "AMOUNT" }, financing_cash_flow: { key: "financingCashFlow", label: "融資現金流", format: "AMOUNT" }, capital_expenditure: { key: "capitalExpenditure", label: "資本支出", format: "AMOUNT" }, shares_outstanding: { key: "sharesOutstanding", label: "流通股數", format: "COUNT" }, "valuation.pe.ttm.point_in_time": { key: "pe", label: "本益比（近四季）", format: "PE_MULTIPLE" }, "yahoo.event.cashDividend": { key: "dividend", label: "現金股利", format: "PER_SHARE" },
    "financial.revenue": { key: "revenue", label: "營收", format: "AMOUNT" }, "financial.basic_eps": { key: "eps", label: "每股盈餘", format: "PER_SHARE" }, "financial.gross_profit": { key: "grossProfit", label: "毛利", format: "AMOUNT" }, "financial.operating_income": { key: "operatingIncome", label: "營業利益", format: "AMOUNT" }, "financial.net_income": { key: "netIncome", label: "淨利", format: "AMOUNT" }, "financial.total_assets": { key: "totalAssets", label: "總資產", format: "AMOUNT" }, "financial.total_liabilities": { key: "totalLiabilities", label: "總負債", format: "AMOUNT" }, "financial.shareholders_equity": { key: "shareholdersEquity", label: "股東權益", format: "AMOUNT" }, "financial.ending_cash_and_cash_equivalents": { key: "cash", label: "現金及約當現金", format: "AMOUNT" }, "financial.operating_cash_flow": { key: "operatingCashFlow", label: "營業現金流", format: "AMOUNT" }, "financial.investing_cash_flow": { key: "investingCashFlow", label: "投資現金流", format: "AMOUNT" }, "financial.financing_cash_flow": { key: "financingCashFlow", label: "融資現金流", format: "AMOUNT" },
    // 2026-11-13（ChatGPT審查第2項）: 兩個來源（TWSE官方BWIBBU／Yahoo trailingPE）VERIFIED都是
    // 近四季（TTM）本益比，不是預估本益比——標題直接寫清楚，不讓使用者誤會成前瞻估值。
    "valuation.pe": { key: "pe", label: "本益比（近四季）", format: "PE_MULTIPLE" }, "yahoo_fundamentals.pe": { key: "pe", label: "本益比（近四季）", format: "PE_MULTIPLE" },
    "yahoo_fundamentals.dividendYield": { key: "dividendYield", label: "殖利率", format: "PERCENT" },
    "yahoo_fundamentals.grossMargin": { key: "grossMargin", label: "毛利率", format: "PERCENT" },
    "yahoo_fundamentals.profitMargin": { key: "netMargin", label: "淨利率", format: "PERCENT" },
    "yahoo_fundamentals.revenueGrowth": { key: "revenueGrowth", label: "營收成長率", format: "PERCENT" },
    "yahoo_fundamentals.earningsGrowth": { key: "epsGrowth", label: "獲利成長率", format: "PERCENT" },
    "yahoo.balance-sheet.ordinarySharesNumber": { key: "sharesOutstanding", label: "流通股數", format: "COUNT" },
  };
  // 2026-11-08（使用者核准，第37輪指令第五點本益比來源核實）: 本益比同時有兩筆候選來源——
  // "valuation.pe"（source=TWSE_OFFICIAL_BWIBBU）跟"yahoo_fundamentals.pe"（source=
  // YAHOO_QUOTE_SUMMARY，全球版雅虎財經API）。VERIFIED：2330/2317/2454三檔實測，
  // valuation.pe跟雅虎奇摩(tw.stock.yahoo.com)個股頁上實際顯示的本益比逐檔完全一致
  // （24.75/14.80/55.99），yahoo_fundamentals.pe跟雅虎奇摩不一致（22.98/15.61/57.13）。
  // 規則是照抄雅虎奇摩，所以本益比一律優先採用valuation.pe；非台股（沒有TWSE官方BWIBBU
  // 資料、不適用「照抄雅虎奇摩」規則）才退回yahoo_fundamentals.pe。排序上只動「pe」這個
  // 輸出key的來源優先順序，不影響其他欄位既有的period_end排序。
  const PE_METRIC_PRIORITY = ["valuation.pe", "valuation.pe.ttm.point_in_time", "yahoo_fundamentals.pe"];
  const orderedFacts = [...facts].sort((a, b) => {
    const pa = PE_METRIC_PRIORITY.indexOf(a.metric), pb = PE_METRIC_PRIORITY.indexOf(b.metric);
    if (pa === -1 && pb === -1) return 0;
    if (pa === -1) return 1;
    if (pb === -1) return -1;
    return pa - pb;
  });
  const result: StockLiteMetric[] = [];
  for (const fact of orderedFacts) {
    const mapped = labels[fact.metric];
    if (!mapped || seen.has(mapped.key)) continue;
    const raw = numberOrNull(fact.value);
    if (raw == null) continue;
    seen.add(mapped.key);
    const period = periodLabelFor(fact.periodEnd, fact.fiscalPeriod);
    let display: string;
    // 2026-11-08（使用者核准，第37輪指令第三點排版修正）: 主數字跟期別/日期原本擠在同一行
    // 大字裡（"...（期別）"），改成用換行字元分隔——前端（手機App的ResearchMetric／
    // MetricSection）統一照「\n」切成「主數字獨立一行大字」＋「期別/日期單獨一行灰色小字」，
    // 不再是同一行塞兩種資訊。
    switch (mapped.format) {
      case "AMOUNT": display = `${formatTwdAmount(raw, fact.unit)}\n${period}`; break;
      case "PER_SHARE": display = `${raw.toFixed(2)} 元\n${period}`; break;
      case "PE_MULTIPLE": display = `${mapped.label} ${raw.toFixed(2)} 倍\n${period}`; break;
      case "PERCENT": display = `${(raw * 100).toFixed(2)}%\n${period}`; break;
      case "COUNT": display = `${Math.round(raw).toLocaleString("zh-TW")} 股\n${period}`; break;
    }
    result.push({ key: mapped.key, label: mapped.label, value: display });
  }
  if (facts[0]?.periodEnd) result.push({ key: "fundamentalsAsOf", label: "基本面資料日期", value: facts[0].periodEnd.toISOString().slice(0, 10) });
  return result;
};

const analyticMetrics = (rows: Array<{ asOf: Date; timeframe: string; metricKey: string; window: number; value: unknown; stateValue: string | null }>): StockLiteMetric[] => {
  const latest = rows[0]?.asOf?.getTime();
  if (!latest) return [];
  const timeframeLabel: Record<string, string> = { DAILY: "日線", WEEKLY: "週線", MONTHLY: "月線" };
  const metricLabel: Record<string, string> = {
    SMA: "SMA", EMA: "EMA", RSI: "RSI", MACD: "MACD", ROC: "ROC", MOMENTUM: "Momentum",
    REALIZED_VOLATILITY: "歷史波動率", DRAWDOWN: "回撤", ADX: "ADX", PLUS_DI: "+DI", MINUS_DI: "-DI",
    RELATIVE_VOLUME: "相對成交量", VOLUME_ZSCORE: "成交量 Z 分數", BREAKOUT_STATE: "突破／跌破",
    TREND_STATE: "趨勢狀態", MOMENTUM_STATE: "動能狀態", VOLATILITY_STATE: "波動狀態",
    PRICE_VOLUME_STATE: "價量狀態", TIMEFRAME_ALIGNMENT: "多週期綜合",
    DISTANCE_FROM_52W_HIGH: "距 52 週高點", DISTANCE_FROM_52W_LOW: "距 52 週低點",
  };
  const stateLabel = (value: string) => ({
    STRONG_UPTREND: "強勢偏多", UPTREND: "偏多", STRONG_DOWNTREND: "強勢偏空", DOWNTREND: "偏空",
    NEUTRAL: "中性", BULLISH_ALIGNED: "多週期偏多", MOSTLY_BULLISH: "多數週期偏多",
    BEARISH_ALIGNED: "多週期偏空", MOSTLY_BEARISH: "多數週期偏空", MIXED: "週期分歧",
    HIGH_BREAKOUT: "向上突破", LOW_BREAKDOWN: "向下跌破", INPUT_INSUFFICIENT: "資料尚未提供",
  } as Record<string, string>)[value] ?? value.replaceAll("_", " ");
  return rows.filter((row) => row.asOf.getTime() === latest && (row.value != null || row.stateValue)).map((row) => {
    const label = metricLabel[row.metricKey] ?? row.metricKey;
    const percent = ["ROC", "REALIZED_VOLATILITY", "DRAWDOWN", "DISTANCE_FROM_52W_HIGH", "DISTANCE_FROM_52W_LOW"].includes(row.metricKey);
    const value = row.stateValue ? stateLabel(row.stateValue) : numberOrNull(row.value);
    return { key: `analytic_${row.timeframe}_${row.metricKey}_${row.window}`, label: `${timeframeLabel[row.timeframe] ?? row.timeframe} ${label}${row.window ? `（${row.window}）` : ""}`, value: typeof value === "number" && percent ? value * 100 : value, ...(percent ? { unit: "%" } : {}) };
  });
};

export async function getStockDetail(symbol: string): Promise<ServiceResponse<{ identity: CanonicalIdentity; metrics: SummaryMetrics; sector: string | null; industry: string | null; liteMetrics: StockLiteMetric[] }>> {
  const key = decodeURIComponent(symbol).trim();
  if (!key) throw new WebDataError("INVALID_QUERY", "A stock symbol is required.");
  // 2026-11-08（使用者回報第39輪第四點，效能修正）: stock_yahoo_hk_profile 查詢（52週/市值/公司
  // 簡介）原本寫在主查詢「之後」、依序等主查詢的 row.id 才開始查，兩次資料庫往返變成完全序列。
  // 實際上 hkProfile 只需要 stockId，不需要主查詢帶回的其他欄位——改成先用一個很輕量的查詢單獨
  // 解出 id，再把「原本的主查詢（含 financialFacts/versionedAnalytics 等重的 include）」跟
  // 「hkProfile 查詢」用 Promise.all 平行送出，省掉 hkProfile 那段原本疊加在主查詢後面的序列
  // 等待時間（實測約 300-500ms），不改變任何一條查詢本身的篩選條件或回傳欄位。
  const resolvedId = await resolveStockId(key);
  if (!resolvedId) throw new WebDataError("NOT_FOUND", "Stock not found.");
  const [row, hkProfileRows] = await Promise.all([
    prisma.stock.findFirstOrThrow({ where: { id: resolvedId }, select: { id: true, ticker: true, yahooSymbol: true, companyName: true, companyNameZh: true, currency: true, exchange: true, country: true, status: true, latestClose: true, latestDate: true, updatedAt: true, sector: true, industry: true, financialFacts: { orderBy: [{ periodEnd: "desc" }, { publicationDate: "desc" }], take: 200, select: { metric: true, value: true, unit: true, currency: true, periodEnd: true, fiscalPeriod: true } }, versionedAnalytics: { orderBy: [{ asOf: "desc" }, { timeframe: "asc" }, { metricKey: "asc" }], take: 160, select: { asOf: true, timeframe: true, metricKey: true, window: true, value: true, stateValue: true } }, history: { orderBy: { date: "desc" }, take: 2, select: { date: true, close: true, volume: true, source: true, sourceSymbol: true, updatedAt: true, importedAt: true } }, technical: { orderBy: { date: "desc" }, take: 1, select: { date: true, ma5: true, ma20: true, ma60: true, ma120: true, ma240: true, ema12: true, ema26: true, macd: true, macdSignal: true, macdHistogram: true, kdK: true, kdD: true, rsi14: true, atr14: true, bollingerUpper: true, bollingerMiddle: true, bollingerLower: true, volumeMa20: true, obv: true, marketStructure: true, relativeStrength: true } } } }),
    // 2026-11-12: 52週區間/市值serve時自算（見下方computeSelfRange），不再從這張表讀；這裡只
    // 剩公司簡介（美股CMoney/台股MOPS）跟流通在外股數（美股CMoney/台股官方開放資料，自算市值用）。
    // 畫面顯示用的日期直接附在數值文字裡，抓不到就是undefined，經過下面metric()過濾後自然
    // 顯示「暫無資料」。
    prisma.$queryRawUnsafe<Array<{ company_profile: string | null; company_profile_as_of_date: Date | null; shares_outstanding: unknown; shares_outstanding_as_of_date: Date | null; profile_source: string | null }>>(
      `SELECT company_profile, company_profile_as_of_date, shares_outstanding, shares_outstanding_as_of_date, profile_source FROM stock_yahoo_hk_profile WHERE stock_id = $1`,
      resolvedId,
    ),
  ]);
  const hkProfile = hkProfileRows[0];
  const isUsExchange = US_EXCHANGES_FOR_SELF_COMPUTE.includes(row.exchange ?? "");
  const isTwExchange = TW_EXCHANGES_FOR_SELF_COMPUTE.includes(row.exchange ?? "");
  const selfRange = isUsExchange || isTwExchange ? await computeSelfRange(resolvedId) : null;
  const profileSourceLabel = hkProfile?.profile_source === "CMONEY_US0026" ? "CMoney美股公司簡介頁"
    : hkProfile?.profile_source === "TWSE_MOPS_T05ST03" ? "證交所公開資訊觀測站" : "來源未提供";
  const latest = row.history[0];
  const previous = row.history[1];
  const asOf = latest?.date ?? row.latestDate;
  const currentPrice = numberOrNull(latest?.close ?? row.latestClose);
  const previousPrice = numberOrNull(previous?.close);
  const change = currentPrice != null && previousPrice != null ? currentPrice - previousPrice : null;
  const changePercent = change != null && previousPrice ? change / previousPrice * 100 : null;
  const technical = row.technical[0];
  const source = latest?.source ?? null;
  const provenance = buildProvenance({ source, sourceRecordId: latest?.sourceSymbol, asOfDate: asOf, lastUpdated: latest?.updatedAt ?? latest?.importedAt ?? row.updatedAt });
  const trend = numberOrNull(technical?.ma20) != null && numberOrNull(technical?.ma60) != null ? (Number(technical?.ma20) >= Number(technical?.ma60) ? "中期趨勢偏多" : "中期趨勢偏空") : null;
  const signal = numberOrNull(technical?.macd) != null && numberOrNull(technical?.macdSignal) != null ? (Number(technical?.macd) >= Number(technical?.macdSignal) ? "MACD 位於訊號線上方" : "MACD 位於訊號線下方") : null;
  // 2026-11-08（使用者核准，第37輪指令第三點排版修正）: 主數字跟「資料日期：…，來源：…」原本
  // 擠在同一行大字裡，改成換行分隔（前端統一照「\n」切成大字主數字＋灰色小字日期/來源兩行）；
  // 52週區間加千分位（"1,375 – 2,590"，千分位+「 – 」全形連接，不是裸減號)。
  const thousands = (n: number) => n.toLocaleString("en-US", { maximumFractionDigits: 0 });
  // 2026-11-12（使用者核准，台股跟進美股做法）: 52週區間/市值美股/台股都改成本程式自算
  // （見computeSelfRange/formatMarketCapZh/twOfficialSharesOutstanding.ts上方註解），不再
  // 區分市場——雅虎財經香港站（台股原本的來源）持續被擋，不再對它發任何逐檔請求。
  const sharesSourceLabel = isUsExchange ? "CMoney" : "證交所／櫃買中心官方開放資料";
  const week52Range = selfRange
    ? `${thousands(selfRange.low)} – ${thousands(selfRange.high)}\n${selfRange.isFullYear ? "近一年" : `實際涵蓋期間 ${selfRange.fromDate} ～ ${selfRange.toDate}`}，來源：本程式計算（依本資料庫收盤價）`
    : null;
  const marketCapDisplay = currentPrice != null && hkProfile?.shares_outstanding != null
    ? `${formatMarketCapZh(currentPrice * Number(hkProfile.shares_outstanding), row.currency)}\n流通在外股數資料日期：${hkProfile.shares_outstanding_as_of_date?.toISOString().slice(0, 10) ?? ""}，來源：本程式計算（最新收盤價 × ${sharesSourceLabel}流通在外股數）`
    : null;
  const companyProfileDisplay = hkProfile?.company_profile
    ? `${hkProfile.company_profile}\n資料日期：${hkProfile.company_profile_as_of_date?.toISOString().slice(0, 10) ?? ""}，來源：${profileSourceLabel}`
    : null;
  return { data: { identity: identity(row), metrics: { ...metrics(row), priceOrNav: currentPrice, change, changePercent, asOfDate: isoOrNull(asOf) }, sector: row.sector, industry: row.industry, liteMetrics: [
    { key: "52_week_range", label: "52週區間", value: week52Range },
    { key: "market_cap", label: "市值", value: marketCapDisplay },
    { key: "description", label: "公司簡介", value: companyProfileDisplay },
    { key: "marketCap", label: "Market Cap", value: null },
    { key: "pe", label: "P/E", value: null },
    { key: "eps", label: "EPS", value: null },
    { key: "dividend", label: "Dividend", value: null },
    { key: "sector", label: "產業類別", value: row.sector }, { key: "industry", label: "所屬產業", value: row.industry }, ...latestFacts(row.financialFacts),
    { key: "trend", label: "趨勢", value: trend }, { key: "ma5", label: "5 日均線", value: numberOrNull(technical?.ma5) }, { key: "ma20", label: "20 日均線", value: numberOrNull(technical?.ma20) }, { key: "ma60", label: "60 日均線", value: numberOrNull(technical?.ma60) }, { key: "ma120", label: "120 日均線", value: numberOrNull(technical?.ma120) }, { key: "ma240", label: "240 日均線", value: numberOrNull(technical?.ma240) }, { key: "ema12", label: "12 日指數均線", value: numberOrNull(technical?.ema12) }, { key: "ema26", label: "26 日指數均線", value: numberOrNull(technical?.ema26) },
    { key: "rsi14", label: "RSI（14）", value: numberOrNull(technical?.rsi14) }, { key: "kdK", label: "KD K 值", value: numberOrNull(technical?.kdK) }, { key: "kdD", label: "KD D 值", value: numberOrNull(technical?.kdD) },
    { key: "macd", label: "MACD", value: numberOrNull(technical?.macd) },
    { key: "macdSignal", label: "MACD 訊號線", value: numberOrNull(technical?.macdSignal) }, { key: "macdHistogram", label: "MACD 柱狀值", value: numberOrNull(technical?.macdHistogram) },
    { key: "atr14", label: "ATR（14）", value: numberOrNull(technical?.atr14) }, { key: "bollingerUpper", label: "布林通道上緣", value: numberOrNull(technical?.bollingerUpper) }, { key: "bollingerMiddle", label: "布林通道中線", value: numberOrNull(technical?.bollingerMiddle) }, { key: "bollingerLower", label: "布林通道下緣", value: numberOrNull(technical?.bollingerLower) },
    // 2026-12-01（功能與數據完整度總盤點 第11項，成交量子分類）
    { key: "volumeMa20", label: "成交量20日均量", value: numberOrNull(technical?.volumeMa20) }, { key: "obv", label: "OBV（能量潮）", value: numberOrNull(technical?.obv) },
    // 2026-12-02（功能與數據完整度總盤點 第7項，市場結構/相對強弱子分類）: marketStructure是
    // 最近一次確認事件的carry-forward標籤（跟其他指標"目前最新一筆非null值就算可用"同一套
    // 慣例），hh/hl/lh/ll/bos/choch/breakout/breakdown八個各自只在「目前最新狀態正好是這個
    // 事件」時才有值，用於選單逐一點亮對應項目——不是每天都八個同時為true。"False Breakout"
    // 故意不輸出任何metric，選單維持無資料（已知、刻意的缺口，不是bug）。
    ...(() => {
      const ms = technical?.marketStructure as { hh?: boolean; hl?: boolean; lh?: boolean; ll?: boolean; bos?: boolean; choch?: boolean; breakout?: boolean; breakdown?: boolean; label?: string | null } | null | undefined;
      const label = ms?.label ?? null;
      return [
        { key: "marketStructure", label: "市場結構", value: label },
        { key: "hh", label: "HH", value: label === "HH" ? "true" : null },
        { key: "hl", label: "HL", value: label === "HL" ? "true" : null },
        { key: "lh", label: "LH", value: label === "LH" ? "true" : null },
        { key: "ll", label: "LL", value: label === "LL" ? "true" : null },
        { key: "bos", label: "BOS", value: label === "BOS" ? "true" : null },
        { key: "choch", label: "CHoCH", value: label === "CHoCH" ? "true" : null },
        { key: "breakout", label: "Breakout", value: label === "Breakout" ? "true" : null },
        { key: "breakdown", label: "Breakdown", value: label === "Breakdown" ? "true" : null },
      ];
    })(),
    ...(() => {
      const rs = technical?.relativeStrength as { benchmarkIndexId?: string; rsLine?: number | null; relReturn20d?: number | null; relReturn60d?: number | null; industryRelReturn20d?: number | null } | null | undefined;
      return [
        { key: "relativeStrength", label: "相對強弱（20日對大盤超額報酬）", value: numberOrNull(rs?.relReturn20d) },
        { key: "relStrengthLine", label: "相對強弱線", value: numberOrNull(rs?.rsLine) },
        { key: "relReturn20d", label: "相對基準報酬（20日）", value: numberOrNull(rs?.relReturn20d) },
        { key: "relReturn60d", label: "相對基準報酬（60日）", value: numberOrNull(rs?.relReturn60d) },
        // 2026-12-02（使用者第2項技術決定）: 同市場、同產業（stocks.industry）股票的20日報酬平均
        // 相比——同業不含自己少於5檔時後端就不會算，這裡維持null、不湊數顯示。
        { key: "industryRelReturn20d", label: "相對產業表現（20日）", value: numberOrNull(rs?.industryRelReturn20d) },
      ];
    })(),
    // 2026-11-08（使用者回報第34輪第8點第二次指正）: volume這裡存的本來就是雅虎每日K線candle
    // 自己的volume欄位（不是meta.regularMarketVolume那個含盤後/零股的欄位），VERIFIED：雅虎API
    // 的candle volume跟雅虎奇摩網站上的成交量基準一致（已確認2330.TW 11/6候選值結算後為
    // 97,176,862，換算97,177張，對得上使用者看到的「約九萬七千張」）；只是台股DB裡這一列是收盤
    // 剛結束、Yahoo資料還沒最終結算時寫入的早期數字，排程下次重新抓這天會自動覆蓋成正確值，這裡
    // 沒有欄位錯誤不用換來源。單位改成台股慣用的「張」（1張=1000股），非台股維持股數不換算。
    // 2026-11-13（ChatGPT審查第14項）: 美股（非TWSE/TPEx）成交量原本沒有單位，改標「股」；
    // 台股維持原本的「張」（1張=1000股）。
    { key: "volume", label: "成交量", value: latest?.volume == null ? null : (row.exchange === "TWSE" || row.exchange === "TPEx" || row.exchange === "TPEX") ? Math.round(Number(latest.volume) / 1000) : Number(latest.volume), unit: latest?.volume == null ? undefined : (row.exchange === "TWSE" || row.exchange === "TPEx" || row.exchange === "TPEX") ? "張" : "股" }, { key: "signal", label: "目前訊號", value: signal },
    ...analyticMetrics(row.versionedAnalytics),
    // 2026-12-12（第十三輪，VERIFIED修正bug）: 原本優先用versionedAnalytics[0]?.asOf，這張表
    // 跟stock_technical是不同pipeline、停更時間可能差好幾個月（2330.TW VERIFIED versionedAnalytics
    // 停在2026-08-14，但stock_technical本身每天正常更新）——這個欄位語意是「技術資料日期」，
    // 應該反映實際算出technical分析指標（ma/rsi/kd等，technical metrics本身就是用technical
    // 算的）那組資料的日期，不是另一張表自己的停更狀態，改成以technical?.date為主，
    // versionedAnalytics只在technical本身沒有資料時才當備援。
    { key: "technicalAsOf", label: "技術資料日期", value: technical?.date.toISOString().slice(0, 10) ?? row.versionedAnalytics[0]?.asOf.toISOString().slice(0, 10) ?? null },
  ] }, meta: { asOfDate: provenance.asOfDate, lastUpdated: provenance.lastUpdated, freshnessStatus: row.status === "SUSPENDED" ? "SUSPENDED" : freshnessStatus(asOf, "MARKET_DAY"), source, provenance, coverageStatus: "FULL" }, pagination: null, error: null };
}

export async function getStockHistory(symbol: string, query: HistoryQuery = {}): Promise<ServiceResponse<Array<{ date: string; open: number | null; high: number | null; low: number | null; close: number; adjustedClose: number | null; volume: number | null }>>> {
  const { page, pageSize, skip } = normalizePagination(query.page, query.pageSize);
  const resolvedStockId = await resolveStockId(decodeURIComponent(symbol).trim());
  if (!resolvedStockId) throw new WebDataError("NOT_FOUND", "Stock not found.");
  const stock = await prisma.stock.findFirstOrThrow({ where: { id: resolvedStockId }, select: { id: true, ticker: true, exchange: true } });
  const cursorDate = query.cursor ? new Date(query.cursor) : null;
  if (cursorDate && Number.isNaN(cursorDate.getTime())) throw new WebDataError("INVALID_QUERY", "Invalid history cursor.");
  const where = { stockId: stock.id, date: { ...(query.from ? { gte: query.from } : {}), ...(query.to ? { lte: query.to } : {}), ...(cursorDate ? { lt: cursorDate } : {}) } };
  const [total, rows] = await Promise.all([prisma.stockHistory.count({ where }), prisma.stockHistory.findMany({ where, skip: cursorDate ? 0 : skip, take: pageSize, orderBy: { date: "desc" } })]);
  const latest = rows[0];
  const provenance = buildProvenance({ source: latest?.source, sourceRecordId: latest?.sourceSymbol, asOfDate: latest?.date, lastUpdated: latest?.updatedAt ?? latest?.importedAt ?? latest?.createdAt });
  const splitNotes = new Set<string>();
  const data = rows.map((row) => {
    const { ratio, notes } = splitAdjustmentFor("STOCK", stock.ticker, row.date);
    notes.forEach((n) => splitNotes.add(n));
    const div = (v: number | null) => v == null ? null : v / ratio;
    return { date: row.date.toISOString(), open: div(numberOrNull(row.open)), high: div(numberOrNull(row.high)), low: div(numberOrNull(row.low)), close: div(Number(row.close))!, adjustedClose: div(numberOrNull(row.adjustedClose)), volume: numberOrNull(row.volume) };
  });
  // 2026-11-12（ChatGPT審查第11項，同一個根因連帶修正）: 跟etfService.ts的getEtfHistory同一個
  // 問題——TWSE/TPEx個股的MARKET_DAY新鮮度不該用猜的交易日曆判斷，改用twAwareFreshnessStatus()
  // 跟交易所官方確認過的最新交易日比較。
  const stockFreshness = await twAwareFreshnessStatus(stock.exchange, latest?.date, "MARKET_DAY");
  return { data, meta: { asOfDate: provenance.asOfDate, lastUpdated: provenance.lastUpdated, freshnessStatus: stockFreshness, source: provenance.source, provenance, coverageStatus: "FULL", splitAdjustmentNote: splitNotes.size ? Array.from(splitNotes).join(" ") : null }, pagination: paginationMeta(page, pageSize, total, rows.length === pageSize ? rows.at(-1)?.date.toISOString() ?? null : null), error: null };
}
