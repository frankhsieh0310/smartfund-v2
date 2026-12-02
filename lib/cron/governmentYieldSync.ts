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

export function stableUuid(namespace: string, key: string): string {
  const hex = createHash("sha256").update(`${namespace}:${key}`).digest("hex").slice(0, 32).split("");
  hex[12] = "5";
  hex[16] = ((Number.parseInt(hex[16], 16) & 3) | 8).toString(16);
  return `${hex.slice(0, 8).join("")}-${hex.slice(8, 12).join("")}-${hex.slice(12, 16).join("")}-${hex.slice(16, 20).join("")}-${hex.slice(20).join("")}`;
}

type YieldObservation = { tenor: string; observationDate: string; value: number };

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
    const res = await fetch(url, { headers: { Accept: "text/csv", "User-Agent": "SmartFund Government Yield/1.0" }, signal: AbortSignal.timeout(45_000) });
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
