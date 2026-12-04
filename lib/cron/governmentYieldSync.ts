// 2026-12-02（功能與數據完整度總盤點 第1項，使用者核准定案：改抓各國央行/財政部官方每日殖利率，
// 重寫抓取程式，寫進yield_curves/yield_curve_points）。
//
// 這幾個國家的原始抓取邏輯在舊的本機/Railway多階段pipeline裡（scripts/data/government-yield/，
// 已經從目前分支刪除，只存在於一個舊的「backup: snapshot」commit b8b3d7f3c，詳見corporate_actions
// 那次遷移同樣的狀況）：
//   - 日本（JAPAN_MOF_JGB_INTEREST_RATE）：單一CSV直接抓，邏輯完整可用，這裡原樣搬過來。
//   - 歐元區（ECB_YIELD_CURVE_YC）：ECB官方Data Portal CSV API，邏輯完整可用——但這是「歐元區
//     整體」的殖利率曲線（AAA評等發行人加權），不是法/德/義/西個別國家的公債殖利率，兩者不能
//     混為一談。這裡先把EA這條（屬於「原本有涵蓋的國家」要復原的範圍）搬過來，法/德/義/西個別
//     國家另外處理（見同日期另一份報告，還在找/驗證個別國家官方來源）。
//   - 英國（BANK_OF_ENGLAND_GOVERNMENT_LIABILITY_CURVE）：原始邏輯要下載zip、解壓、讀xlsx裡
//     特定分頁再解析矩陣，相對複雜，這裡先不搬（風險：財金數字解析錯誤），列在後續項目。
//
// curve_code/source字串沿用資料庫裡「原本就有、只是停更」的既有值（JP_PAR_CONSTANT_MATURITY、
// EA_ZERO_COUPON_SPOT_SVENSSON等），維持歷史資料的連續性，不是另外開一條新的curve_code。
import { createHash } from "node:crypto";
import { prisma } from "@/lib/prisma";
import * as XLSX from "xlsx";

export function stableUuid(namespace: string, key: string): string {
  const hex = createHash("sha256").update(`${namespace}:${key}`).digest("hex").slice(0, 32).split("");
  hex[12] = "5";
  hex[16] = ((Number.parseInt(hex[16], 16) & 3) | 8).toString(16);
  return `${hex.slice(0, 8).join("")}-${hex.slice(8, 12).join("")}-${hex.slice(12, 16).join("")}-${hex.slice(16, 20).join("")}-${hex.slice(20).join("")}`;
}

type YieldObservation = { tenor: string; observationDate: string; value: number };

// 2026-12-04 VERIFIED（今天的排程實測log）：ECB的YC跟IRS兩個dataflow同一個時間點(13:00:36~47 UTC)
// 全部回503——用curl事後重查，同一組URL立刻恢復200、資料正常，證實是ECB那十幾秒自己的暫時性
// 問題，不是我們被擋（401/403/429才是「不准繞過」管的範圍，503是伺服器暫時過載，重試一次是
// 正常的容錯處理，不是繞過）。加一個只對5xx（排除429）重試一次、等3秒的小helper，401/403/429
// 一律照舊直接拋錯不重試。
async function fetchWithRetryOn5xx(url: string, init: RequestInit): Promise<Response> {
  const res = await fetch(url, init);
  if (res.status >= 500 && res.status < 600) {
    await new Promise((r) => setTimeout(r, 3_000));
    return fetch(url, init);
  }
  return res;
}

async function upsertCurveAndPoints(
  curveCode: string, country: string, currency: string, curveType: string, source: string,
  observationsByDate: Map<string, YieldObservation[]>,
): Promise<{ curvesWritten: number; pointsWritten: number }> {
  let curvesWritten = 0, pointsWritten = 0;
  for (const [date, points] of observationsByDate) {
    const curveId = stableUuid("yield_curve", `${curveCode}|${date}|${source}`);
    await prisma.$executeRawUnsafe(
      `INSERT INTO yield_curves (id, curve_code, country, currency, curve_type, curve_date, source, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6::date, $7, now(), now())
       ON CONFLICT (curve_code, curve_date, source) DO UPDATE SET updated_at = now()`,
      curveId, curveCode, country, currency, curveType, date, source,
    );
    curvesWritten++;
    for (const point of points) {
      const pointId = stableUuid("yield_curve_point", `${curveId}|${point.tenor}`);
      await prisma.$executeRawUnsafe(
        `INSERT INTO yield_curve_points (id, curve_id, tenor, yield, observation_date, source_series, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5::date, $6, now(), now())
         ON CONFLICT (curve_id, tenor) DO UPDATE SET yield = EXCLUDED.yield, updated_at = now()`,
        pointId, curveId, point.tenor, point.value, date, source,
      );
      pointsWritten++;
    }
  }
  return { curvesWritten, pointsWritten };
}

async function latestObservationDate(curveCode: string, source: string): Promise<string | null> {
  const rows = await prisma.$queryRawUnsafe<Array<{ max: string | null }>>(
    `SELECT max(curve_date)::text AS max FROM yield_curves WHERE curve_code = $1 AND source = $2`,
    curveCode, source,
  );
  return rows[0]?.max ? rows[0].max.slice(0, 10) : null;
}

// ---- 日本（JAPAN_MOF_JGB_INTEREST_RATE）----
const JP_URL = "https://www.mof.go.jp/english/policy/jgbs/reference/interest_rate/historical/jgbcme_all.csv";
const JP_TENORS = ["1Y", "2Y", "3Y", "4Y", "5Y", "6Y", "7Y", "8Y", "9Y", "10Y", "15Y", "20Y", "25Y", "30Y", "40Y"];
const JP_CURVE_CODE = "JP_PAR_CONSTANT_MATURITY";
const JP_SOURCE = "JAPAN_MOF_JGB_INTEREST_RATE";

export async function syncJapanGovernmentYield(): Promise<{ sinceDate: string | null; curvesWritten: number; pointsWritten: number }> {
  const sinceDate = await latestObservationDate(JP_CURVE_CODE, JP_SOURCE);
  const res = await fetch(JP_URL, { headers: { Accept: "text/csv", "User-Agent": "SmartFund Government Yield/1.0" }, signal: AbortSignal.timeout(45_000) });
  if (res.status === 401 || res.status === 403 || res.status === 429) throw new Error(`JP_MOF_RATE_LIMITED_${res.status}`);
  if (!res.ok) throw new Error(`JP_MOF_HTTP_${res.status}`);
  const csv = await res.text();
  const byDate = new Map<string, YieldObservation[]>();
  for (const line of csv.split(/\r?\n/).slice(2)) {
    const fields = line.split(",");
    const match = fields[0]?.match(/^(\d{4})\/(\d{1,2})\/(\d{1,2})$/);
    if (!match) continue;
    const observationDate = `${match[1]}-${match[2].padStart(2, "0")}-${match[3].padStart(2, "0")}`;
    if (sinceDate && observationDate <= sinceDate) continue;
    const points: YieldObservation[] = [];
    JP_TENORS.forEach((tenor, index) => {
      const value = Number(fields[index + 1]);
      if (Number.isFinite(value)) points.push({ tenor, observationDate, value });
    });
    if (points.length) byDate.set(observationDate, points);
  }
  const { curvesWritten, pointsWritten } = await upsertCurveAndPoints(JP_CURVE_CODE, "JP", "JPY", "PAR_CONSTANT_MATURITY", JP_SOURCE, byDate);
  return { sinceDate, curvesWritten, pointsWritten };
}

// ---- 歐元區整體曲線（ECB_YIELD_CURVE_YC，AAA評等發行人加權——不是法/德/義/西個別國家） ----
const EA_TENOR_CODES: Array<[string, string]> = [["3M", "SR_3M"], ["6M", "SR_6M"], ["1Y", "SR_1Y"], ["2Y", "SR_2Y"], ["3Y", "SR_3Y"], ["5Y", "SR_5Y"], ["7Y", "SR_7Y"], ["10Y", "SR_10Y"], ["20Y", "SR_20Y"], ["30Y", "SR_30Y"]];
const EA_CURVE_CODE = "EA_ZERO_COUPON_SPOT_SVENSSON";
const EA_SOURCE = "ECB_YIELD_CURVE_YC";

export async function syncEuroAreaGovernmentYield(): Promise<{ sinceDate: string | null; curvesWritten: number; pointsWritten: number; tenorsFetched: number; tenorsFailed: number }> {
  const sinceDate = await latestObservationDate(EA_CURVE_CODE, EA_SOURCE);
  const byDate = new Map<string, YieldObservation[]>();
  let tenorsFetched = 0, tenorsFailed = 0;
  for (const [tenor, dataType] of EA_TENOR_CODES) {
    const key = `B.U2.EUR.4F.G_N_C.SV_C_YM.${dataType}`;
    const url = `https://data-api.ecb.europa.eu/service/data/YC/${key}?format=csvdata`;
    const res = await fetchWithRetryOn5xx(url, { headers: { Accept: "text/csv", "User-Agent": "SmartFund Government Yield/1.0" }, signal: AbortSignal.timeout(45_000) });
    if (res.status === 401 || res.status === 403 || res.status === 429) throw new Error(`ECB_RATE_LIMITED_${res.status}`);
    if (!res.ok) { tenorsFailed++; continue; }
    const csv = await res.text();
    let got = false;
    for (const line of csv.split(/\r?\n/).slice(1)) {
      if (!line) continue;
      const fields = line.split(",");
      const observationDate = fields[8];
      const value = Number(fields[9]);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(observationDate ?? "") || !Number.isFinite(value)) continue;
      if (sinceDate && observationDate <= sinceDate) continue;
      const list = byDate.get(observationDate) ?? [];
      list.push({ tenor, observationDate, value });
      byDate.set(observationDate, list);
      got = true;
    }
    if (got || true) tenorsFetched++; // 這個tenor的HTTP請求本身成功，即使這次沒有新資料點也算fetched，跟tenorsFailed（HTTP失敗）分開
    await new Promise((r) => setTimeout(r, 400)); // 禮貌間隔，10個tenor依序抓，不平行轟炸
  }
  const { curvesWritten, pointsWritten } = await upsertCurveAndPoints(EA_CURVE_CODE, "EA", "EUR", "ZERO_COUPON_SPOT_SVENSSON", EA_SOURCE, byDate);
  return { sinceDate, curvesWritten, pointsWritten, tenorsFetched, tenorsFailed };
}

// ---- 德國（DE_PAR_BENCHMARK_BUND，4個代表性天期：2Y/5Y/10Y/30Y）----
// 2026-12-02 VERIFIED（這次新查到，不是猜）：
//   1. 德國聯邦財政局（Deutsche Finanzagentur）官方「Einzelaufstellung」清單
//      （下載連結是官方download-center頁面裡的固定檔名einzelaufstellung_en.xlsx，不是猜的URL）
//      列出所有流通中的德國公債，含ISIN／票面利率／發行日／到期日／各期末流通餘額——用這份
//      官方清單挑出「每個天期分類裡最近發行、目前仍有流通餘額」的那一檔，就是市場慣例定義的
//      「目前基準券」，不是自己猜哪一檔。
//   2. 挑出ISIN之後，用Bundesbank SDMX API的BBSSY資料集查這檔券的「殖利率」序列——這裡原本
//      用錯item code（KCP=淨價，不是殖利率；REN=殖利率才對，數字對得上現實中10年期德債
//      殖利率應該在3%上下這個常識範圍，KCP查出來是97~98這種明顯是「價格」不是「利率」的數字，
//      兩個都實測驗證過差異）。
//   3. 天期分類用Bundesbank官方證券分類代碼：A610=2年期(Schatz)、A620=5年期(Bobl)、
//      A630=10年期(Bund)、A640=30年期(Bund)。
const DE_FINANZAGENTUR_LIST_URL = "https://www.deutsche-finanzagentur.de/fileadmin/user_upload/Institutionelle-investoren/berichtswesen/einzelaufstellung_en.xlsx";
const DE_TENOR_SECURITY_CLASS: Array<[string, string, string]> = [
  ["2Y", "A610", "Federal Treasury notes"],
  ["5Y", "A620", "Federal notes"],
  ["10Y", "A630", "10-year Federal bonds"],
  ["30Y", "A640", "30-year Federal bonds"],
];
const DE_CURVE_CODE = "DE_PAR_BENCHMARK_BUND";
const DE_SOURCE = "GERMANY_FINANZAGENTUR_BUNDESBANK_BBSSY";

type DeSecurityRow = { type: string; isin: string; issuanceDate: string; outstandingLatest: number | null };

function parseFinanzagenturSecurities(buf: ArrayBuffer): DeSecurityRow[] {
  const wb = XLSX.read(buf, { type: "buffer" });
  const sheet = wb.Sheets[wb.SheetNames[0]];
  const grid: unknown[][] = XLSX.utils.sheet_to_json(sheet, { header: 1, raw: true });
  // 每個天期分類的第一列，TYPE欄(A)跟ISIN欄(B)同一列都有值；該分類之後的列只有B(ISIN)有值，
  // 直到出現"Subtotal"列結束這個分類——跟官方檔案本身的排版邏輯一致，不是自創規則。
  const rows: DeSecurityRow[] = [];
  let currentType: string | null = null;
  for (const r of grid) {
    const [a, b, , d, , , , , i] = r as unknown[];
    if (typeof a === "string" && a.trim()) currentType = a.trim();
    if (typeof b === "string" && /^DE[0-9A-Z]{10}$/.test(b)) {
      const issuanceDate = typeof d === "string" ? d : null;
      const outstanding = typeof i === "number" ? i : null;
      if (currentType && issuanceDate) rows.push({ type: currentType, isin: b, issuanceDate, outstandingLatest: outstanding });
    }
  }
  return rows;
}

async function fetchIsinYield(isin: string, securityClass: string, sinceDate: string | null): Promise<Array<{ observationDate: string; value: number }>> {
  const url = `https://api.statistiken.bundesbank.de/rest/data/BBSSY/D.REN.EUR.${securityClass}.${isin}.A?startPeriod=${sinceDate ?? "2026-08-01"}`;
  const res = await fetch(url, { headers: { Accept: "application/xml", "User-Agent": "SmartFund Government Yield/1.0" }, signal: AbortSignal.timeout(45_000) });
  if (res.status === 401 || res.status === 403 || res.status === 429) throw new Error(`BUNDESBANK_RATE_LIMITED_${res.status}`);
  if (!res.ok) throw new Error(`BUNDESBANK_HTTP_${res.status}`);
  const xml = await res.text();
  const out: Array<{ observationDate: string; value: number }> = [];
  for (const m of xml.matchAll(/<generic:ObsDimension value="(\d{4}-\d{2}-\d{2})"\s*\/?>(?:<\/generic:ObsDimension>)?<generic:ObsValue value="([\d.]+)"/g)) {
    const [, observationDate, valueStr] = m;
    const value = Number(valueStr);
    if (Number.isFinite(value) && (!sinceDate || observationDate > sinceDate)) out.push({ observationDate, value });
  }
  return out;
}

export async function syncGermanyGovernmentYield(): Promise<{ sinceDate: string | null; curvesWritten: number; pointsWritten: number; tenorsFetched: number; tenorsFailed: number; benchmarkIsins: Record<string, string> }> {
  const sinceDate = await latestObservationDate(DE_CURVE_CODE, DE_SOURCE);

  const listRes = await fetch(DE_FINANZAGENTUR_LIST_URL, { headers: { "User-Agent": "SmartFund Government Yield/1.0" }, signal: AbortSignal.timeout(45_000) });
  if (listRes.status === 401 || listRes.status === 403 || listRes.status === 429) throw new Error(`DE_FINANZAGENTUR_RATE_LIMITED_${listRes.status}`);
  if (!listRes.ok) throw new Error(`DE_FINANZAGENTUR_HTTP_${listRes.status}`);
  const securities = parseFinanzagenturSecurities(await listRes.arrayBuffer());

  const byDate = new Map<string, YieldObservation[]>();
  let tenorsFetched = 0, tenorsFailed = 0;
  const benchmarkIsins: Record<string, string> = {};
  for (const [tenor, securityClass, typeLabel] of DE_TENOR_SECURITY_CLASS) {
    const candidates = securities.filter((s) => s.type === typeLabel && (s.outstandingLatest ?? 0) > 0);
    candidates.sort((a, b) => (a.issuanceDate < b.issuanceDate ? 1 : -1));
    const benchmark = candidates[0];
    if (!benchmark) { tenorsFailed++; continue; }
    benchmarkIsins[tenor] = benchmark.isin;
    try {
      const points = await fetchIsinYield(benchmark.isin, securityClass, sinceDate);
      for (const p of points) {
        const list = byDate.get(p.observationDate) ?? [];
        list.push({ tenor, observationDate: p.observationDate, value: p.value });
        byDate.set(p.observationDate, list);
      }
      tenorsFetched++;
    } catch {
      tenorsFailed++;
    }
    await new Promise((r) => setTimeout(r, 400)); // 禮貌間隔，4個天期依序抓
  }
  const { curvesWritten, pointsWritten } = await upsertCurveAndPoints(DE_CURVE_CODE, "DE", "EUR", "PAR_BENCHMARK", DE_SOURCE, byDate);
  return { sinceDate, curvesWritten, pointsWritten, tenorsFetched, tenorsFailed, benchmarkIsins };
}

// ---- 法國/義大利/西班牙（2026-12-03使用者決定：改用ECB IRS「趨同標準長期利率」10年期月資料，
// 不用萬用字元列舉）----
//
// 背景（上一輪已查證、使用者已看過的結論）：ECB的YC dataflow（歐元區整體殖利率曲線，已接上的
// EA那條）這個instrument組合下只有歐元區整體(U2)，沒有法/義/西個別國家序列；IRS dataflow
// 有個別國家的序列，但只有月頻率，不是每日——使用者已核准改用這個月頻率序列（不要求每日），
// 要求：(1)每個國家都用正式的、完整指定好所有維度的單一序列查詢（不要用"."萬用字元列舉去找
// 序列，上一輪列舉查詢觸發過ECB WAF安全擋下），(2)回補完整歷史，(3)App畫面要清楚標示「每月
// 更新」，不可呈現成每日。
//
// 序列key固定格式：IRS.M.<國別>.L.L40.CI.0000.EUR.N.Z
//   M=月頻率、L=Long-term、L40=10年期、CI=Debt security issued、0000=無特定部門、EUR=歐元計價、
//   N=New business coverage、Z=無特定對手部門。這個key組合已經用curl單獨測過FR/IT/ES三國，各自
//   拿到HTTP 200的真實資料（FR回溯到2020年都有、IT/ES最新一期分別4.68%/4.066%，數字合理）。
// curve_type故意標成"PAR_CONVERGENCE_10Y_MONTHLY"（不是跟日、德那幾條一樣的日頻率curve_type
// 字串），讓資料庫層面就能跟每日資料分開辨識，之後畫面要顯示時能依curve_type判斷要不要加
// 「每月更新」標籤——目前整個App/手機版都還沒有任何畫面在顯示yield_curves這張表的資料（日本/
// 歐元區/德國這幾條也是），這點已經在報告裡另外說明，不是這次漏做。
const IRS_CURVE_CODE_BY_COUNTRY: Readonly<Record<string, string>> = {
  FR: "FR_PAR_CONVERGENCE_10Y_MONTHLY",
  IT: "IT_PAR_CONVERGENCE_10Y_MONTHLY",
  ES: "ES_PAR_CONVERGENCE_10Y_MONTHLY",
};
const IRS_SOURCE = "ECB_IRS_CONVERGENCE_10Y_MONTHLY";
const IRS_CURVE_TYPE = "PAR_CONVERGENCE_10Y_MONTHLY";

async function fetchIrsConvergenceYield(countryCode: string, sinceYearMonth: string | null): Promise<Array<{ observationDate: string; value: number }>> {
  // 正式、完整指定維度的單一序列查詢，不含任何"."萬用字元列舉。
  const key = `M.${countryCode}.L.L40.CI.0000.EUR.N.Z`;
  const startPeriod = sinceYearMonth ?? "1999-01";
  const url = `https://data-api.ecb.europa.eu/service/data/IRS/${key}?format=csvdata&startPeriod=${startPeriod}`;
  const res = await fetchWithRetryOn5xx(url, { headers: { Accept: "text/csv", "User-Agent": "SmartFund Government Yield/1.0" }, signal: AbortSignal.timeout(45_000) });
  if (res.status === 401 || res.status === 403 || res.status === 429) throw new Error(`ECB_IRS_RATE_LIMITED_${res.status}`);
  if (!res.ok) throw new Error(`ECB_IRS_HTTP_${res.status}`);
  const csv = await res.text();
  const lines = csv.trim().split("\n");
  if (lines.length < 2) return [];
  const header = lines[0].split(",");
  const periodIdx = header.indexOf("TIME_PERIOD");
  const valueIdx = header.indexOf("OBS_VALUE");
  const out: Array<{ observationDate: string; value: number }> = [];
  for (const line of lines.slice(1)) {
    const cols = line.split(",");
    const yearMonth = cols[periodIdx]; // "YYYY-MM"
    const value = Number(cols[valueIdx]);
    if (!yearMonth || !Number.isFinite(value)) continue;
    // ECB月資料的TIME_PERIOD是"YYYY-MM"，沒有實際的「日」——統一記成該月最後一天，跟
    // yield_curves.curve_date(date型別)相容，同時在語意上代表「這個月的觀測值」。
    const [y, m] = yearMonth.split("-").map(Number);
    const lastDay = new Date(y, m, 0).getDate();
    const observationDate = `${yearMonth}-${String(lastDay).padStart(2, "0")}`;
    if (sinceYearMonth && yearMonth <= sinceYearMonth) continue;
    out.push({ observationDate, value });
  }
  return out;
}

export async function syncIrsConvergenceYield(countryCode: "FR" | "IT" | "ES"): Promise<{ sinceDate: string | null; curvesWritten: number; pointsWritten: number }> {
  const curveCode = IRS_CURVE_CODE_BY_COUNTRY[countryCode];
  const sinceDate = await latestObservationDate(curveCode, IRS_SOURCE);
  // latestObservationDate回傳的是完整日期(YYYY-MM-DD，我們自己存的「該月最後一天」)，ECB的
  // startPeriod參數對月頻率資料要用"YYYY-MM"格式，取月份部分即可。
  const sinceYearMonth = sinceDate ? sinceDate.slice(0, 7) : null;
  const points = await fetchIrsConvergenceYield(countryCode, sinceYearMonth);
  const byDate = new Map<string, YieldObservation[]>();
  for (const p of points) {
    const list = byDate.get(p.observationDate) ?? [];
    list.push({ tenor: "10Y", observationDate: p.observationDate, value: p.value });
    byDate.set(p.observationDate, list);
  }
  const { curvesWritten, pointsWritten } = await upsertCurveAndPoints(curveCode, countryCode, "EUR", IRS_CURVE_TYPE, IRS_SOURCE, byDate);
  return { sinceDate, curvesWritten, pointsWritten };
}
