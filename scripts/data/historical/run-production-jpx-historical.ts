import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { PrismaClient } from "@prisma/client";
import {
  acquireLifecycleLock, completeLifecycleRun, createLifecycleRun, createSummary,
  failLifecycleRun, heartbeatLifecycleLock, loadLifecycleResumeCheckpoint,
  pauseLifecycleRun, persistLifecycleCheckpoint, recoverOrphanedLifecycleRun,
  releaseLifecycleLock,
} from "../production/run-lifecycle.ts";

type Stock = { id: string; ticker: string; yahooSymbol: string; companyName: string; exchange: string; isActive: boolean };
type Candle = { date: string; open: number | null; high: number | null; low: number | null; close: number; adjustedClose: number | null; volume: number | null };
type Market = "JPX" | "KSC" | "KOE" | "HKG" | "SHH" | "SHZ" | "SES" | "TOR" | "NEO" | "VAN" | "CNQ" | "PAR";

const rawMarket = process.argv.find((v) => v.startsWith("--market="))?.slice(9).trim().toUpperCase();
if (!rawMarket) throw new Error("MARKET_REQUIRED:pass an explicitly supported exchange");
if (!(["JPX", "KSC", "KOE", "HKG", "SHH", "SHZ", "SES", "TOR", "NEO", "VAN", "CNQ", "PAR"] as string[]).includes(rawMarket)) throw new Error(`UNSUPPORTED_HISTORICAL_MARKET:${rawMarket}`);
const MARKET = rawMarket as Market;
const DRY_RUN = process.argv.includes("--dry-run");
const maxArg = process.argv.find((v) => v.startsWith("--max-symbols="))?.slice(14);
const MAX_SYMBOLS = Number.parseInt(maxArg ?? "25", 10);
if (!Number.isSafeInteger(MAX_SYMBOLS) || MAX_SYMBOLS < 1 || MAX_SYMBOLS > 250) throw new Error(`INVALID_MAX_SYMBOLS:${maxArg ?? ""}`);
const CONFIG: Record<Market, { jobId: string; dailyJobId: string | null; rawDirectory: string }> = {
  JPX: { jobId: "stock-price-jpx-historical", dailyJobId: "japan-yahoo-daily", rawDirectory: "jpx" },
  KSC: { jobId: "stock-price-ksc-historical", dailyJobId: "korea-yahoo-daily", rawDirectory: "ksc" },
  KOE: { jobId: "stock-price-koe-historical", dailyJobId: "korea-yahoo-daily", rawDirectory: "koe" },
  HKG: { jobId: "stock-price-hkg-historical", dailyJobId: "hong-kong-yahoo-daily", rawDirectory: "hkg" },
  SHH: { jobId: "stock-price-shh-historical", dailyJobId: "china-shanghai-yahoo-daily", rawDirectory: "shh" },
  SHZ: { jobId: "stock-price-shz-historical", dailyJobId: "china-shenzhen-yahoo-daily", rawDirectory: "shz" },
  SES: { jobId: "stock-price-ses-historical", dailyJobId: null, rawDirectory: "ses" },
  TOR: { jobId: "stock-price-tor-historical", dailyJobId: "canada-yahoo-daily", rawDirectory: "tor" },
  NEO: { jobId: "stock-price-neo-historical", dailyJobId: "canada-yahoo-daily", rawDirectory: "neo" },
  VAN: { jobId: "stock-price-van-historical", dailyJobId: "canada-yahoo-daily", rawDirectory: "van" },
  CNQ: { jobId: "stock-price-cnq-historical", dailyJobId: "canada-yahoo-daily", rawDirectory: "cnq" },
  PAR: { jobId: "stock-price-par-historical", dailyJobId: "france-yahoo-daily", rawDirectory: "par" },
};
const MARKET_STOCK_PREFIXES: Partial<Record<Market, readonly string[]>> = {
  SHH: ["600", "601", "603", "605", "688", "689", "900"],
  SHZ: ["000", "001", "002", "003", "200", "300", "301"],
};
const MARKET_STOCK_REGEX: Partial<Record<Market, string>> = {
  SHH: "^(600|601|603|605|688|689|900)[0-9]{3}$",
  SHZ: "^(000|001|002|003|200|300|301)[0-9]{3}$",
};
const MARKET_TICKER_EXCLUSION_REGEX: Partial<Record<Market, string>> = {
  TOR: "-(DB[A-Z]?|WT[A-Z]?|WS[A-Z]?|CV|RT[A-Z]?|R)$",
  NEO: "-(DB[A-Z]?|WT[A-Z]?|WS[A-Z]?|CV|RT[A-Z]?|R)$",
  VAN: "-(DB[A-Z]?|WT[A-Z]?|WS[A-Z]?|CV|RT[A-Z]?|R)$",
  CNQ: "-(DB[A-Z]?|WT[A-Z]?|WS[A-Z]?|CV|RT[A-Z]?|R)$",
};
const NON_STOCK_NAME_REGEX = /\bfund\b|etf\b|\b(bond|debenture|warrant|bitcoin|ether|crypto)\b|physical (gold|silver|uranium|platinum|palladium)/i;
const NON_STOCK_NAME_SQL = "(^|[^[:alpha:]])fund([^[:alpha:]]|$)|etf([^[:alpha:]]|$)|(^|[^[:alpha:]])(bond|debenture|warrant|bitcoin|ether|crypto)([^[:alpha:]]|$)|physical (gold|silver|uranium|platinum|palladium)";
const JOB_ID = CONFIG[MARKET].jobId;
const DAILY_JOB_ID = CONFIG[MARKET].dailyJobId;
const RUN_TYPE = "STOCK_PRICE_HISTORICAL";
const RAW_ROOT = path.resolve("runtime", "historical", "yahoo", CONFIG[MARKET].rawDirectory);

// 2026-11-17（效能修復, Fix 2）: findMissingStocks() 是 pg_stat_statements 比對出來的
// 「stocks s WHERE ... NOT EXISTS (stock_history) ...」全表 NOT EXISTS 掃描之一（4.3天內
// 5,349次呼叫、累計27,443秒），這支腳本每次被本機排程叫起都會先呼叫一次它來判斷「這個市場
// 還有沒有缺歷史資料的股票」(line ~309)，即使這個市場早就全部補完、長期都是0筆，也還是
// 每次都重新全表掃一次。這裡加一個跟 run-fund-risk-performance-latest.ts 同一招的檔案式
// backoff：上次掃描若是0筆，且距今不到 MISSING_STOCKS_SCAN_BACKOFF_MS，這次直接跳過查詢、
// 視為0筆，不送出 NOT EXISTS SQL；只影響「要不要重新掃描缺口」本身，不改每日正常資料更新
// 的頻率，也不改這支腳本原有的 lifecycle/lock/checkpoint 機制。
const MISSING_STOCKS_SCAN_BACKOFF_MS = 6 * 60 * 60 * 1000; // 6小時
const missingStocksScanStatePath = path.join(RAW_ROOT, "..", `${CONFIG[MARKET].rawDirectory}-missing-scan-state.json`);
async function readMissingStocksScanState(): Promise<{ lastScanAt: string; lastMissingCount: number } | null> {
  try { return JSON.parse(await readFile(missingStocksScanStatePath, "utf8")); } catch { return null; }
}
async function writeMissingStocksScanState(lastMissingCount: number): Promise<void> {
  await mkdir(path.dirname(missingStocksScanStatePath), { recursive: true });
  await writeFile(missingStocksScanStatePath, JSON.stringify({ lastScanAt: new Date().toISOString(), lastMissingCount }, null, 2));
}
const prisma = new PrismaClient({ datasources: { db: { url: process.env.DIRECT_URL ?? process.env.DATABASE_URL } } });
const EXCLUDED_NON_STOCK_SYMBOLS = new Set<string>();
const OFFICIAL_CNQ_STOCK_TICKERS = new Set<string>();
const OFFICIAL_PAR_STOCK_TICKERS = new Set<string>();
let officialCnqSource: string | null = null;
let officialParSource: string | null = null;

function stockScopeWhere() {
  return {
    exchange: MARKET,
    isActive: true,
    ...(MARKET_STOCK_PREFIXES[MARKET]
      ? { OR: MARKET_STOCK_PREFIXES[MARKET]!.map((prefix) => ({ ticker: { startsWith: prefix } })) }
      : {}),
    ...(MARKET === "CNQ" && OFFICIAL_CNQ_STOCK_TICKERS.size > 0
      ? { ticker: { in: [...OFFICIAL_CNQ_STOCK_TICKERS] } }
      : {}),
    ...(MARKET === "PAR" && OFFICIAL_PAR_STOCK_TICKERS.size > 0
      ? { ticker: { in: [...OFFICIAL_PAR_STOCK_TICKERS] } }
      : {}),
    ...(EXCLUDED_NON_STOCK_SYMBOLS.size > 0
      ? { yahooSymbol: { notIn: [...EXCLUDED_NON_STOCK_SYMBOLS] } }
      : {}),
  };
}

function parseSemicolonRow(line: string): string[] {
  const values: string[] = [];
  let value = "", quoted = false;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index]!;
    if (char === '"') {
      if (quoted && line[index + 1] === '"') { value += '"'; index += 1; }
      else quoted = !quoted;
    } else if (char === ";" && !quoted) { values.push(value); value = ""; }
    else value += char;
  }
  values.push(value);
  return values;
}

async function loadOfficialParStockUniverse(): Promise<void> {
  if (MARKET !== "PAR") return;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 30_000);
  try {
    const source = "https://live.euronext.com/en/product_directory/data/stocks-all-places/download?mics=XPAR";
    const response = await fetch(source, { headers: { "User-Agent": "SmartFund Global Stock Historical" }, signal: controller.signal });
    if (!response.ok) throw new Error(`EURONEXT_XPAR_HTTP_${response.status}`);
    const contentType = response.headers.get("content-type") ?? "";
    if (!contentType.toLowerCase().includes("text/csv")) throw new Error(`EURONEXT_XPAR_UNEXPECTED_CONTENT_TYPE:${contentType}`);
    const lines = (await response.text()).split(/\r?\n/);
    const headerIndex = lines.findIndex((line) => line.replace(/^\uFEFF/, "").startsWith("Name;ISIN;Symbol;Market;Currency;"));
    if (headerIndex < 0) throw new Error("EURONEXT_XPAR_HEADER_NOT_FOUND");
    const header = parseSemicolonRow(lines[headerIndex]!.replace(/^\uFEFF/, ""));
    const nameIndex = header.indexOf("Name"), symbolIndex = header.indexOf("Symbol"), marketIndex = header.indexOf("Market");
    if (nameIndex < 0 || symbolIndex < 0 || marketIndex < 0) throw new Error("EURONEXT_XPAR_REQUIRED_COLUMNS_MISSING");
    const prohibited = /\b(?:bsa\d*|warrant|certificate|tracker)\b/i;
    for (const line of lines.slice(headerIndex + 1)) {
      if (!line.trim()) continue;
      const row = parseSemicolonRow(line);
      const name = row[nameIndex]?.trim() ?? "", symbol = row[symbolIndex]?.trim() ?? "", market = row[marketIndex]?.trim() ?? "";
      if (!symbol || !market.toLowerCase().includes("paris") || NON_STOCK_NAME_REGEX.test(name) || prohibited.test(name)) continue;
      OFFICIAL_PAR_STOCK_TICKERS.add(symbol);
    }
    if (OFFICIAL_PAR_STOCK_TICKERS.size < 250) throw new Error(`MARKET_SCOPE_UNCONFIRMED:PAR_OFFICIAL_STOCK_UNIVERSE_${OFFICIAL_PAR_STOCK_TICKERS.size}`);
    officialParSource = "EURONEXT_XPAR_STOCKS_CSV";
  } finally { clearTimeout(timeout); }
}

async function loadOfficialCnqStockUniverse(): Promise<void> {
  if (MARKET !== "CNQ") return;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 30_000);
  try {
    const indexResponse = await fetch("https://thecse.com/api/activity-summaries", { signal: controller.signal });
    if (!indexResponse.ok) throw new Error(`CSE_ACTIVITY_SUMMARIES_HTTP_${indexResponse.status}`);
    const index = await indexResponse.json() as { dailyCSE?: { contents?: string[] } };
    const filename = index.dailyCSE?.contents?.find((value) => /^CSEListed\.Daily\.Market\.Summary\.\d{4}-\d{2}-\d{2}\.txt$/.test(value));
    if (!filename) throw new Error("CSE_OFFICIAL_SUMMARY_NOT_FOUND");
    const summaryResponse = await fetch(`https://market-reports-primary.thecse.com/CSEListed/Daily/Summary/${filename}`, { signal: controller.signal });
    if (!summaryResponse.ok) throw new Error(`CSE_OFFICIAL_SUMMARY_HTTP_${summaryResponse.status}`);
    const summary = await summaryResponse.text();
    const tickerExclusion = new RegExp(MARKET_TICKER_EXCLUSION_REGEX.CNQ!, "i");
    for (const line of summary.split(/\r?\n/)) {
      const [rawName, rawSymbol] = line.split("\t");
      if (!rawName || !rawSymbol) continue;
      const companyName = rawName.trim(), ticker = rawSymbol.trim().replace(/\./g, "-");
      if (!ticker || ticker === "Symbol" || NON_STOCK_NAME_REGEX.test(companyName) || tickerExclusion.test(ticker)) continue;
      OFFICIAL_CNQ_STOCK_TICKERS.add(ticker);
    }
    if (OFFICIAL_CNQ_STOCK_TICKERS.size < 100) throw new Error(`MARKET_SCOPE_UNCONFIRMED:CNQ_OFFICIAL_STOCK_UNIVERSE_${OFFICIAL_CNQ_STOCK_TICKERS.size}`);
    officialCnqSource = filename;
  } finally { clearTimeout(timeout); }
}

async function loadExplicitNonStockSymbols(): Promise<void> {
  const [etfs, assets, namedCandidates] = await Promise.all([
    prisma.etf.findMany({ select: { code: true } }),
    prisma.asset.findMany({ where: { assetType: { in: ["ETF", "FUND"] } }, select: { code: true } }),
    prisma.stock.findMany({
      where: { exchange: MARKET },
      select: { yahooSymbol: true, companyName: true },
    }),
  ]);
  const tickerExclusion = MARKET_TICKER_EXCLUSION_REGEX[MARKET] ? new RegExp(MARKET_TICKER_EXCLUSION_REGEX[MARKET]!, "i") : null;
  const named = namedCandidates.filter((row) => NON_STOCK_NAME_REGEX.test(row.companyName) || tickerExclusion?.test(row.yahooSymbol.replace(/\.[A-Z]+$/i, "")));
  for (const symbol of [...etfs.map((row) => row.code), ...assets.map((row) => row.code), ...named.map((row) => row.yahooSymbol)]) {
    if (symbol) EXCLUDED_NON_STOCK_SYMBOLS.add(symbol);
  }
  if (EXCLUDED_NON_STOCK_SYMBOLS.size === 0) throw new Error(`MARKET_SCOPE_UNCONFIRMED:${MARKET}_NON_STOCK_REGISTRY_EMPTY`);
}

function isWithinMarketStockScope(stock: Pick<Stock, "ticker" | "yahooSymbol" | "companyName" | "exchange" | "isActive">): boolean {
  const prefixes = MARKET_STOCK_PREFIXES[MARKET];
  const explicitStock = !prefixes || prefixes.some((prefix) => stock.ticker.startsWith(prefix));
  const prohibitedTicker = MARKET_TICKER_EXCLUSION_REGEX[MARKET] ? new RegExp(MARKET_TICKER_EXCLUSION_REGEX[MARKET]!, "i").test(stock.ticker) : false;
  const explicitNonStock = EXCLUDED_NON_STOCK_SYMBOLS.has(stock.yahooSymbol) || NON_STOCK_NAME_REGEX.test(stock.companyName) || prohibitedTicker;
  const officialCnqStock = MARKET !== "CNQ" || OFFICIAL_CNQ_STOCK_TICKERS.has(stock.ticker);
  const officialParStock = MARKET !== "PAR" || OFFICIAL_PAR_STOCK_TICKERS.has(stock.ticker);
  return stock.exchange === MARKET && stock.isActive && explicitStock && officialCnqStock && officialParStock && !explicitNonStock;
}

async function dailyWriterState(): Promise<{ activeLocks: number; activeRuns: number }> {
  if (!DAILY_JOB_ID) {
    const runs = await prisma.productionSchedulerRun.findMany({
      where: { exchange: MARKET, status: { in: ["RUNNING", "IN_PROGRESS", "PAUSE_REQUESTED"] }, startedAt: { gt: new Date(Date.now() - 10 * 60_000) } },
      select: { jobId: true },
    });
    const jobIds = [...new Set(runs.map((run) => run.jobId).filter((jobId) => jobId !== JOB_ID))];
    const activeLocks = jobIds.length === 0 ? 0 : await prisma.productionSchedulerLock.count({ where: { jobId: { in: jobIds }, expiresAt: { gt: new Date() } } });
    return { activeLocks, activeRuns: jobIds.length };
  }
  const [activeLocks, activeRuns] = await Promise.all([
    prisma.productionSchedulerLock.count({ where: { jobId: DAILY_JOB_ID, expiresAt: { gt: new Date() }, updatedAt: { gt: new Date(Date.now() - 10 * 60_000) } } }),
    prisma.productionSchedulerRun.count({ where: { jobId: DAILY_JOB_ID, status: { in: ["RUNNING", "IN_PROGRESS", "PAUSE_REQUESTED"] } } }),
  ]);
  return { activeLocks, activeRuns };
}

async function fetchYahoo(stock: Stock): Promise<{ candles: Candle[]; raw: string }> {
  if (!isWithinMarketStockScope(stock) || !stock.yahooSymbol) throw new Error(`STOCK_OUTSIDE_MARKET_SCOPE:${stock.ticker}`);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 30_000);
  try {
    const period2 = Math.floor((Date.now() + 86_400_000) / 1_000);
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(stock.yahooSymbol)}?period1=0&period2=${period2}&interval=1d&events=history`;
    const response = await fetch(url, { headers: { "User-Agent": "SmartFund Global Stock Historical" }, signal: controller.signal });
    if (!response.ok) throw new Error(`YAHOO_HTTP_${response.status}`);
    const raw = await response.text();
    const payload = JSON.parse(raw) as { chart?: { result?: Array<{ timestamp?: number[]; indicators?: { quote?: Array<Record<string, Array<number | null>>>; adjclose?: Array<{ adjclose?: Array<number | null> }> } }> } };
    const result = payload.chart?.result?.[0];
    if (!result) throw new Error("YAHOO_NO_DATA");
    const quote = result.indicators?.quote?.[0] ?? {}, adjusted = result.indicators?.adjclose?.[0]?.adjclose ?? [];
    const candles = (result.timestamp ?? []).flatMap((timestamp, index) => {
      const close = quote.close?.[index];
      if (typeof close !== "number" || !Number.isFinite(close) || close <= 0) return [];
      return [{ date: new Date(timestamp * 1_000).toISOString().slice(0, 10), open: quote.open?.[index] ?? null, high: quote.high?.[index] ?? null,
        low: quote.low?.[index] ?? null, close, adjustedClose: adjusted[index] ?? null, volume: quote.volume?.[index] ?? null }];
    });
    if (candles.length === 0) throw new Error("YAHOO_NO_VALID_CANDLES");
    return { candles, raw };
  } finally { clearTimeout(timeout); }
}

async function archive(stock: Stock, raw: string): Promise<string> {
  const checksum = createHash("sha256").update(raw).digest("hex");
  const directory = path.join(RAW_ROOT, stock.yahooSymbol.replace(/[^A-Za-z0-9._-]/g, "_"));
  await mkdir(directory, { recursive: true });
  const target = path.join(directory, `${checksum}.json`);
  await writeFile(target, raw, { flag: "wx" }).catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw error; });
  return target;
}

async function insertCandles(stock: Stock, candles: Candle[]): Promise<number> {
  if (candles.length < 5) throw new Error(`YAHOO_INSUFFICIENT_HISTORY:${candles.length}`);
  let inserted = 0;
  for (let offset = 0; offset < candles.length; offset += 2_000) {
    const result = await prisma.stockHistory.createMany({
      data: candles.slice(offset, offset + 2_000).map((candle) => ({
        id: randomUUID(), stockId: stock.id, date: new Date(`${candle.date}T00:00:00.000Z`),
        open: candle.open, high: candle.high, low: candle.low, close: candle.close,
        adjustedClose: candle.adjustedClose, volume: candle.volume, source: "YAHOO",
        sourceSymbol: stock.yahooSymbol, providerMethod: "YAHOO_CHART_API",
        importedAt: new Date(), updatedAt: new Date(),
      })),
      skipDuplicates: true,
    });
    inserted += result.count;
  }
  const latest = candles.at(-1)!;
  await prisma.stock.update({ where: { id: stock.id }, data: { latestDate: new Date(`${latest.date}T00:00:00Z`), latestClose: latest.close, historyBackfilledAt: new Date() } });
  return inserted;
}

function errorReason(error: unknown): string {
  if (!(error instanceof Error)) return String(error).slice(0, 500);
  const code = typeof (error as Error & { code?: unknown }).code === "string" ? (error as Error & { code: string }).code : "NO_CODE";
  if (error.name === "PrismaClientValidationError") return `${error.name}:${code}`;
  const message = error.message.split("\n").map((line) => line.trim()).find(Boolean) ?? error.name;
  return `${error.name}:${code}:${message}`.slice(0, 500);
}

async function recordFailure(stock: Stock, error: unknown): Promise<void> {
  const message = errorReason(error);
  const permanent = /YAHOO_(HTTP_404|HTTP_422|NO_DATA|NO_VALID_CANDLES|INSUFFICIENT_HISTORY)/.test(message);
  await prisma.productionSchedulerFailure.upsert({
    where: { jobId_stockId: { jobId: JOB_ID, stockId: stock.id } },
    create: { jobId: JOB_ID, stockId: stock.id, symbol: stock.yahooSymbol, lastError: message, errorType: "YAHOO_HISTORICAL", classification: permanent ? "PARTIAL_SOURCE_DATA" : "RETRYABLE_FAILURE", resolved: false },
    update: { symbol: stock.yahooSymbol, lastError: message, errorType: "YAHOO_HISTORICAL", classification: permanent ? "PARTIAL_SOURCE_DATA" : "RETRYABLE_FAILURE", resolved: false, attempts: { increment: 1 }, lastAttemptedAt: new Date() },
  });
}

async function findMissingStocks(afterTicker: string | null | undefined, limit: number): Promise<Stock[]> {
  const candidates = await prisma.$queryRawUnsafe<Stock[]>(
    `SELECT stock.id, stock.ticker, stock.yahoo_symbol AS "yahooSymbol", stock.company_name AS "companyName", stock.exchange, stock.is_active AS "isActive"
       FROM stocks stock
      WHERE stock.exchange = $1
        AND stock.is_active = TRUE
        AND stock.yahoo_symbol <> ''
        AND stock.ticker > $2
        AND ($4::text IS NULL OR stock.ticker ~ $4)
        AND ($5::text IS NULL OR stock.ticker !~ $5)
        AND NOT EXISTS (SELECT 1 FROM etfs etf WHERE etf.code = stock.yahoo_symbol)
        AND NOT EXISTS (SELECT 1 FROM assets asset WHERE asset.asset_type::text IN ('ETF', 'FUND') AND asset.code = stock.yahoo_symbol)
        AND stock.company_name !~* $6
        AND NOT EXISTS (SELECT 1 FROM stock_history history WHERE history.stock_id = stock.id OFFSET 4 LIMIT 1)
      ORDER BY stock.ticker ASC, stock.id ASC`,
    MARKET,
    afterTicker ?? "",
    limit,
    MARKET_STOCK_REGEX[MARKET] ?? null,
    MARKET_TICKER_EXCLUSION_REGEX[MARKET] ?? null,
    NON_STOCK_NAME_SQL,
  );
  return candidates.filter((stock) => isWithinMarketStockScope(stock)).slice(0, limit);
}

async function main(): Promise<void> {
  console.log(`[GLOBAL_STOCK_HISTORICAL] MARKET=${MARKET} MODE=${DRY_RUN ? "DRY_RUN" : "RUN"} JOB_ID=${JOB_ID}`);
  await loadOfficialCnqStockUniverse();
  await loadOfficialParStockUniverse();
  await loadExplicitNonStockSymbols();
  const universe = await prisma.stock.findMany({ where: { ...stockScopeWhere(), yahooSymbol: { notIn: ["", ...EXCLUDED_NON_STOCK_SYMBOLS] } }, select: { id: true, ticker: true, yahooSymbol: true, companyName: true, exchange: true, isActive: true }, orderBy: [{ ticker: "asc" }, { id: "asc" }] });
  if (universe.length === 0 || universe.some((s) => !isWithinMarketStockScope(s))) throw new Error(`MARKET_SCOPE_UNCONFIRMED:${MARKET}`);
  const resume = await loadLifecycleResumeCheckpoint(prisma, JOB_ID);
  const resumeIndex = resume?.last_symbol ? universe.findIndex((s) => s.ticker === resume.last_symbol) : -1;
  const checkpointPrecedesScopedUniverse = Boolean(
    resume?.last_symbol && MARKET_STOCK_PREFIXES[MARKET] && resume.last_symbol < universe[0]!.ticker,
  );
  if (resume?.last_symbol && resumeIndex < 0 && !checkpointPrecedesScopedUniverse) throw new Error(`CHECKPOINT_OUTSIDE_MARKET_SCOPE:${resume.last_symbol}`);
  // Backoff only applies to a fresh from-scratch scan (no resume cursor) -- a resume cursor means
  // the previous run already found and paused on real remaining work, so that case always re-queries.
  let missing: Stock[];
  if (!resume?.last_symbol) {
    const priorScan = await readMissingStocksScanState();
    const withinBackoffWindow = priorScan
      && priorScan.lastMissingCount === 0
      && Date.now() - new Date(priorScan.lastScanAt).getTime() < MISSING_STOCKS_SCAN_BACKOFF_MS;
    if (withinBackoffWindow) {
      missing = [];
    } else {
      missing = await findMissingStocks(resume?.last_symbol, MAX_SYMBOLS);
      await writeMissingStocksScanState(missing.length);
    }
  } else {
    missing = await findMissingStocks(resume?.last_symbol, MAX_SYMBOLS);
  }
  const [ownLocks, ownRuns, daily] = await Promise.all([
    prisma.productionSchedulerLock.count({ where: { jobId: JOB_ID, expiresAt: { gt: new Date() } } }),
    prisma.productionSchedulerRun.count({ where: { jobId: JOB_ID, status: { in: ["RUNNING", "IN_PROGRESS", "PAUSE_REQUESTED"] }, startedAt: { gt: new Date(Date.now() - 10 * 60_000) } } }),
    dailyWriterState(),
  ]);
  const ready = ownLocks === 0 && ownRuns === 0 && daily.activeLocks === 0 && daily.activeRuns === 0 && missing.length > 0;
  console.log(JSON.stringify({ status: DRY_RUN ? (ready ? "DRY_RUN_READY" : "DRY_RUN_BLOCKED") : "PREFLIGHT_READY", market: MARKET, jobId: JOB_ID, universeCount: universe.length, excludedNonStockCount: EXCLUDED_NON_STOCK_SYMBOLS.size, officialUniverseSource: MARKET === "CNQ" ? officialCnqSource : MARKET === "PAR" ? officialParSource : null, officialStockCount: MARKET === "CNQ" ? OFFICIAL_CNQ_STOCK_TICKERS.size : MARKET === "PAR" ? OFFICIAL_PAR_STOCK_TICKERS.size : null,
    plannedCount: missing.length, plannedSymbols: missing.map((s) => s.ticker), activeLockCount: ownLocks, activeRunCount: ownRuns, dailyJobId: DAILY_JOB_ID,
    dailyActiveLockCount: daily.activeLocks, dailyActiveRunCount: daily.activeRuns, checkpoint: resume ? { lastSymbol: resume.last_symbol, processed: resume.processed, succeeded: resume.succeeded, failed: resume.failed } : null, writesPerformed: false }, null, 2));
  if (DRY_RUN) { if (!ready) process.exitCode = 2; return; }
  if (process.env.LIVE_WRITE_AUTHORIZED !== "true") throw new Error("LIVE_WRITE_NOT_AUTHORIZED");
  if (!ready) throw new Error("PREFLIGHT_BLOCKED");

  const owner = `${process.env.SMARTFUND_NODE_ID ?? "local"}:${process.pid}`;
  const summary = createSummary();
  if (resume) Object.assign(summary, resume.details ?? { attempted: resume.processed, completed: resume.succeeded, success: resume.succeeded, failed: resume.failed });
  let runId: string | null = null, lockHeld = false, lastSymbol = resume?.last_symbol ?? null;
  try {
    await recoverOrphanedLifecycleRun(prisma, JOB_ID);
    lockHeld = await acquireLifecycleLock(prisma, JOB_ID, owner);
    if (!lockHeld) throw new Error(`ACTIVE_OWNER:${JOB_ID}`);
    runId = await createLifecycleRun(prisma, JOB_ID, MARKET, RUN_TYPE, { universeCount: universe.length });
    for (const stock of missing) {
      const collision = await dailyWriterState();
      if (collision.activeLocks || collision.activeRuns) {
        if (lastSymbol) await persistLifecycleCheckpoint(prisma, runId, summary, lastSymbol, { jobId: JOB_ID, runType: RUN_TYPE });
        await pauseLifecycleRun(prisma, runId);
        console.log(JSON.stringify({ status: "PAUSED_DAILY_COLLISION", checkpoint: lastSymbol, processed: summary.attempted })); return;
      }
      summary.attempted += 1;
      try {
        const payload = await fetchYahoo(stock); const archivePath = await archive(stock, payload.raw); const inserted = await insertCandles(stock, payload.candles);
        summary.completed += 1; summary.success += 1; summary.inserted += inserted; if (inserted === 0) summary.noUpdate += 1;
        await prisma.productionSchedulerFailure.deleteMany({ where: { jobId: JOB_ID, stockId: stock.id } });
        console.log(JSON.stringify({ market: MARKET, ticker: stock.ticker, status: "COMPLETE", candles: payload.candles.length, inserted, archivePath, processed: summary.attempted }));
      } catch (error) { summary.failed += 1; summary.retryableFailure += 1; await recordFailure(stock, error); console.error(JSON.stringify({ market: MARKET, ticker: stock.ticker, status: "FAILED", error: errorReason(error), processed: summary.attempted })); }
      lastSymbol = stock.ticker;
      if (summary.attempted % 5 === 0 || stock === missing.at(-1)) { await persistLifecycleCheckpoint(prisma, runId, summary, lastSymbol, { jobId: JOB_ID, runType: RUN_TYPE }); await heartbeatLifecycleLock(prisma, JOB_ID, owner); }
    }
    const hasRemaining = (await findMissingStocks(lastSymbol, 1)).length > 0;
    if (hasRemaining) { await pauseLifecycleRun(prisma, runId); console.log(JSON.stringify({ status: "PAUSED_CHECKPOINTED", market: MARKET, jobId: JOB_ID, remaining: "BOUNDED_SCAN_PENDING", checkpoint: lastSymbol, ...summary })); return; }
    const validation = { status: summary.completed + summary.failed === summary.attempted ? "PASS" : "FAIL", market: MARKET, universe: universe.length, processed: summary.attempted, remaining: 0 };
    await completeLifecycleRun(prisma, runId, summary, null, validation); console.log(JSON.stringify(validation));
  } catch (error) { if (runId) await failLifecycleRun(prisma, runId, error); throw error; }
  finally { if (lockHeld) await releaseLifecycleLock(prisma, JOB_ID, owner); }
}

main().catch((error) => { console.error(error instanceof Error ? error.stack ?? error.message : String(error)); process.exitCode = 1; }).finally(() => prisma.$disconnect());
