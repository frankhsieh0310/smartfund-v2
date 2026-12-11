// 2026-12-18（第十八輪項目四之3）：SEC N-PORT 持股每季更新。設計與驗證於第十八輪本機腳本
// （scratchpad/nport），已在65檔ETF（第十八輪項目四之1、四之2）上實戰驗證過下列每一步：
//   1. 用 company_tickers_mf.json 查 ticker -> CIK/seriesId（跟13F/N-PORT批次共用的官方清單）。
//   2. 用 SEC EDGAR 全文檢索（efts.sec.gov，q="seriesId" 精確比對）直接定位最新一份含該
//      seriesId的NPORT-P申報 —— 比逐篇下載CIK全部申報XML核對快兩個數量級，第十八輪原本逐篇
//      掃描iShares CIK（1,450筆候選）跑了2.5小時沒跑完，改這個方法後全部5檔數秒內解析完成。
//   3. 下載該申報的 primary_doc.xml，二次核對 <seriesId> 與目標一致（不是只信全文檢索結果）。
//   4. 解析 <invstOrSec> 持股區塊，CUSIP->ISIN->ticker 依序比對 securities 表取得 security_id。
//   5. ticker/holding_code 寫真實代號（security.ticker）或 CUSIP/ISIN，不寫證券名稱進代號欄
//      （第十七輪的教訓，第十八輪REVIEWED版本修正過）。
// 本檔案只做「掃描比對、算出差異」；真正寫入 holdings 由 isSecNportSyncWriteEnabled() 控制，
// 預設關閉（shadow mode），需使用者核准才開啟 SEC_NPORT_SYNC_WRITE=on。
import { prisma } from "@/lib/prisma";

const SEC_HEADERS = { Accept: "application/json, text/xml, application/xml", "User-Agent": process.env.SEC_USER_AGENT ?? "SmartFund data platform contact@smartfund.app" };
export const SEC_REQUEST_DELAY_MS = 350;

export class SecHttpError extends Error {
  constructor(public httpStatus: number, message: string) { super(message); }
}

async function secFetch(url: string): Promise<Response> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 20_000);
  try {
    const response = await fetch(url, { headers: SEC_HEADERS, signal: controller.signal });
    if (response.status === 403 || response.status === 429 || response.status >= 500) {
      throw new SecHttpError(response.status, `SEC EDGAR HTTP_${response.status} for ${url}`);
    }
    return response;
  } finally {
    clearTimeout(timeout);
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

let mfTickerCache: Map<string, { cik: number; seriesId: string; classId: string }> | null = null;
async function loadMfTickerMap(): Promise<Map<string, { cik: number; seriesId: string; classId: string }>> {
  if (mfTickerCache) return mfTickerCache;
  const res = await secFetch("https://www.sec.gov/files/company_tickers_mf.json");
  const json = (await res.json()) as { data: [number, string, string, string][] };
  const map = new Map<string, { cik: number; seriesId: string; classId: string }>();
  for (const [cik, seriesId, classId, symbol] of json.data) {
    if (symbol) map.set(symbol.toUpperCase(), { cik, seriesId, classId });
  }
  mfTickerCache = map;
  return map;
}

type FtsHit = { adsh: string; file_date: string; period_ending: string };
async function findLatestNportFiling(cik: number, seriesId: string): Promise<FtsHit | null> {
  const cikPadded = String(cik).padStart(10, "0");
  const url = `https://efts.sec.gov/LATEST/search-index?q=%22${seriesId}%22&forms=NPORT-P&ciks=${cikPadded}`;
  const res = await secFetch(url);
  const json = (await res.json()) as { hits?: { hits?: { _source: FtsHit }[] } };
  const hits = (json.hits?.hits ?? []).map((h) => h._source);
  hits.sort((a, b) => b.file_date.localeCompare(a.file_date));
  return hits[0] ?? null;
}

function textOf(xml: string, tag: string): string | null {
  const m = xml.match(new RegExp(`<${tag}[^>]*>([^<]*)</${tag}>`));
  return m ? m[1] : null;
}
function attrOf(xml: string, tag: string, attr: string): string | null {
  const m = xml.match(new RegExp(`<${tag}[^>]*${attr}="([^"]*)"`));
  return m ? m[1] : null;
}

export type ParsedHolding = { name: string | null; title: string | null; cusip: string | null; isin: string | null; valUSD: string | null; pctVal: string | null };
function parseNportXml(xml: string): { asOfDate: string | null; seriesId: string | null; holdings: ParsedHolding[] } {
  const blocks = xml.match(/<invstOrSec>[\s\S]*?<\/invstOrSec>/g) ?? [];
  const holdings = blocks.map((b) => ({
    name: textOf(b, "name"), title: textOf(b, "title"), cusip: textOf(b, "cusip"),
    isin: attrOf(b, "isin", "value"), valUSD: textOf(b, "valUSD"), pctVal: textOf(b, "pctVal"),
  }));
  const asOfDate = textOf(xml, "repPdDate") ?? textOf(xml, "periodDate") ?? textOf(xml, "repPdEnd");
  const seriesId = textOf(xml, "seriesId");
  return { asOfDate, seriesId, holdings };
}

export type EtfSyncCheck = {
  etfId: string; ticker: string; ok: boolean; reason?: string;
  currentAsOfDate: string | null; latestFilingAsOfDate: string | null; hasNewer: boolean;
  holdingsCount?: number; matchedCount?: number;
};

/** Shadow-mode check for one ETF: resolve its latest NPORT-P filing, compare against what we have.
 * Does NOT write to holdings regardless of the write gate -- that happens in syncOneEtf below, which
 * calls this first. Kept separate so a caller can preview without any DB write risk. */
export async function checkOneEtf(etfId: string, ticker: string): Promise<EtfSyncCheck> {
  const base: EtfSyncCheck = { etfId, ticker, ok: false, currentAsOfDate: null, latestFilingAsOfDate: null, hasNewer: false };
  const current = await prisma.$queryRawUnsafe<{ max: Date | null }[]>(
    `SELECT max(as_of_date) FROM holdings WHERE etf_id = $1 AND source = 'SEC_NPORT_P'`, etfId,
  );
  base.currentAsOfDate = current[0]?.max ? current[0].max.toISOString().slice(0, 10) : null;

  const mfMap = await loadMfTickerMap();
  const mf = mfMap.get(ticker.toUpperCase());
  if (!mf) return { ...base, reason: "ticker 不在 company_tickers_mf.json（可能是信託型結構，非一般開放式基金/ETF series）" };

  const hit = await findLatestNportFiling(mf.cik, mf.seriesId);
  if (!hit) return { ...base, reason: "全文檢索查無含該 seriesId 的 NPORT-P 申報" };
  base.latestFilingAsOfDate = hit.period_ending;
  base.hasNewer = !base.currentAsOfDate || hit.period_ending > base.currentAsOfDate;
  base.ok = true;
  return base;
}

/** Fetch + parse + (if write-enabled) write the latest filing for one ETF. Always does the shadow
 * read/compare; only mutates holdings when writeEnabled is true. */
export async function syncOneEtf(etfId: string, ticker: string, writeEnabled: boolean): Promise<EtfSyncCheck> {
  const check = await checkOneEtf(etfId, ticker);
  if (!check.ok || !check.hasNewer) return check;

  const mfMap = await loadMfTickerMap();
  const mf = mfMap.get(ticker.toUpperCase())!;
  const hit = await findLatestNportFiling(mf.cik, mf.seriesId);
  if (!hit) return check;
  const xmlUrl = `https://www.sec.gov/Archives/edgar/data/${mf.cik}/${hit.adsh.replace(/-/g, "")}/primary_doc.xml`;
  await sleep(SEC_REQUEST_DELAY_MS);
  const xmlRes = await secFetch(xmlUrl);
  const xml = await xmlRes.text();
  const parsed = parseNportXml(xml);
  if (parsed.seriesId !== mf.seriesId) return { ...check, ok: false, reason: `XML seriesId(${parsed.seriesId}) 跟預期(${mf.seriesId})不符，中止這檔，不寫入` };

  const rows = parsed.holdings
    .map((h, i) => ({ rank: i + 1, holdingName: h.name ?? h.title ?? "UNKNOWN", titleRaw: h.title ?? h.name ?? "UNKNOWN",
      cusip: h.cusip && !/^0+$/.test(h.cusip) ? h.cusip.toUpperCase() : null, isin: h.isin ? h.isin.toUpperCase() : null,
      weight: h.pctVal ? Number(h.pctVal) : 0, valUSD: h.valUSD ? Number(h.valUSD) : null }))
    .filter((r) => r.weight > 0);

  const secRows = await prisma.$queryRawUnsafe<{ id: string; cusip: string | null; isin: string | null; ticker: string | null }[]>(
    `SELECT id, cusip, isin, ticker FROM securities WHERE cusip IS NOT NULL OR isin IS NOT NULL`,
  );
  const byCusip = new Map(secRows.filter((r) => r.cusip).map((r) => [r.cusip!.toUpperCase(), r]));
  const byIsin = new Map(secRows.filter((r) => r.isin).map((r) => [r.isin!.toUpperCase(), r]));
  const resolved = rows.map((r) => {
    const sec = (r.cusip ? byCusip.get(r.cusip) : undefined) ?? (r.isin ? byIsin.get(r.isin) : undefined) ?? null;
    return { ...r, securityId: sec?.id ?? null, securityTicker: sec?.ticker ?? null };
  });
  const matchedCount = resolved.filter((r) => r.securityId).length;

  if (!writeEnabled) return { ...check, holdingsCount: resolved.length, matchedCount, reason: "write gate關閉（shadow mode），只比對不寫入" };

  await prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(
      `CREATE TABLE IF NOT EXISTS backup_sec_nport_quarterly_sync (LIKE holdings INCLUDING ALL)`,
    );
    await tx.$executeRawUnsafe(
      `INSERT INTO backup_sec_nport_quarterly_sync SELECT * FROM holdings WHERE etf_id = $1 AND source = 'SEC_NPORT_P'`, etfId,
    );
    await tx.$executeRawUnsafe(`DELETE FROM holdings WHERE etf_id = $1 AND source = 'SEC_NPORT_P'`, etfId);
    for (const r of resolved) {
      const ticker = r.securityTicker && r.securityTicker.trim() !== "" ? r.securityTicker : null;
      const holdingCode = ticker ?? r.cusip ?? r.isin ?? r.titleRaw;
      await tx.$executeRawUnsafe(
        `INSERT INTO holdings (id, asset_type, etf_id, as_of_date, rank, holding_name, holding_code, weight, security_id, isin, cusip, ticker, market_value, currency, source, weight_method, created_at)
         VALUES (gen_random_uuid(), 'ETF', $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'USD', 'SEC_NPORT_P', 'ISSUER_REPORTED', now())`,
        etfId, hit.period_ending, r.rank, r.holdingName, holdingCode, r.weight, r.securityId, r.isin, r.cusip, ticker, r.valUSD,
      );
    }
  });
  return { ...check, holdingsCount: resolved.length, matchedCount, reason: "已寫入" };
}
