// 2026-12-03（使用者指示）: 公債殖利率顯示頁——設計稿等ChatGPT提供、頁面名稱等使用者決定，
// 這次只準備後端讀取介面，不做畫面。資料來源是lib/cron/governmentYieldSync.ts寫的
// yield_curves/yield_curve_points（日本/歐元區/德國/英國/美國既有，法/義/西本輪新增）。
//
// 頻率標記：curve_type字串含"MONTHLY"的（目前只有法/義/西的PAR_CONVERGENCE_10Y_MONTHLY）
// 標成monthly，其餘標成daily——不是用抓取排程週期推算，是直接看寫入時的curve_type本身，
// 這樣就算之後curve_type命名規則變了，這裡也不會因為自己另外維護一份判斷清單而跟寫入端脫節。
import { prisma } from "../../prisma.ts";

export type YieldFrequency = "daily" | "monthly";

export type GovernmentYieldCurveSummary = {
  curveCode: string;
  country: string;
  currency: string;
  curveType: string;
  source: string;
  frequency: YieldFrequency;
  latestDate: string | null;
};

export type GovernmentYieldPoint = { tenor: string; yield: number };

export type GovernmentYieldHistoryPoint = { date: string; yield: number };

function inferFrequency(curveType: string): YieldFrequency {
  return curveType.toUpperCase().includes("MONTHLY") ? "monthly" : "daily";
}

/** 列出目前資料庫裡有資料的每一條公債殖利率曲線（國家+curve_code），含最新觀測日期。 */
export async function listGovernmentYieldCurves(): Promise<GovernmentYieldCurveSummary[]> {
  const rows = await prisma.$queryRawUnsafe<Array<{
    curve_code: string; country: string; currency: string; curve_type: string; source: string; latest_date: Date | null;
  }>>(
    `SELECT curve_code, country, currency, curve_type, source, MAX(curve_date) AS latest_date
       FROM yield_curves
      GROUP BY curve_code, country, currency, curve_type, source
      ORDER BY country, curve_code`,
  );
  return rows.map((r) => ({
    curveCode: r.curve_code,
    country: r.country,
    currency: r.currency,
    curveType: r.curve_type,
    source: r.source,
    frequency: inferFrequency(r.curve_type),
    latestDate: r.latest_date ? r.latest_date.toISOString().slice(0, 10) : null,
  }));
}

/** 單一curve_code目前最新一天、各天期的殖利率（例如德國最新一天的2Y/5Y/10Y/30Y）。 */
export async function getLatestYieldsByCurve(curveCode: string): Promise<{ date: string | null; points: GovernmentYieldPoint[] }> {
  const latest = await prisma.$queryRawUnsafe<Array<{ curve_date: Date }>>(
    `SELECT curve_date FROM yield_curves WHERE curve_code = $1 ORDER BY curve_date DESC LIMIT 1`,
    curveCode,
  );
  if (!latest.length) return { date: null, points: [] };
  const date = latest[0].curve_date.toISOString().slice(0, 10);
  const points = await prisma.$queryRawUnsafe<Array<{ tenor: string; yield: string }>>(
    `SELECT p.tenor, p.yield::text AS yield
       FROM yield_curve_points p
       JOIN yield_curves c ON c.id = p.curve_id
      WHERE c.curve_code = $1 AND c.curve_date = $2::date
      ORDER BY p.tenor_days NULLS LAST, p.tenor_months NULLS LAST, p.tenor`,
    curveCode, date,
  );
  return { date, points: points.map((p) => ({ tenor: p.tenor, yield: Number(p.yield) })) };
}

/** 單一curve_code、單一天期的歷史走勢（例如德國10Y過去N天/月的序列）。sinceDate為null時回傳全部。 */
export async function getYieldHistory(curveCode: string, tenor: string, sinceDate: string | null = null): Promise<GovernmentYieldHistoryPoint[]> {
  const rows = await prisma.$queryRawUnsafe<Array<{ observation_date: Date; yield: string }>>(
    `SELECT p.observation_date, p.yield::text AS yield
       FROM yield_curve_points p
       JOIN yield_curves c ON c.id = p.curve_id
      WHERE c.curve_code = $1 AND p.tenor = $2
        AND ($3::date IS NULL OR p.observation_date >= $3::date)
      ORDER BY p.observation_date ASC`,
    curveCode, tenor, sinceDate,
  );
  return rows.map((r) => ({ date: r.observation_date.toISOString().slice(0, 10), yield: Number(r.yield) }));
}

/** 單一curve_code、單一天期，最新一筆跟前一筆觀測值（算bp變化用）。資料點不足2筆時prior為null。 */
export async function getLatestAndPriorYield(curveCode: string, tenor: string): Promise<{ latestDate: string; latest: number; priorDate: string | null; prior: number | null } | null> {
  const rows = await prisma.$queryRawUnsafe<Array<{ observation_date: Date; yield: string }>>(
    `SELECT p.observation_date, p.yield::text AS yield
       FROM yield_curve_points p
       JOIN yield_curves c ON c.id = p.curve_id
      WHERE c.curve_code = $1 AND p.tenor = $2
      ORDER BY p.observation_date DESC LIMIT 2`,
    curveCode, tenor,
  );
  if (!rows.length) return null;
  const [latest, prior] = rows;
  return {
    latestDate: latest.observation_date.toISOString().slice(0, 10),
    latest: Number(latest.yield),
    priorDate: prior ? prior.observation_date.toISOString().slice(0, 10) : null,
    prior: prior ? Number(prior.yield) : null,
  };
}

// ---- 美國公債 ----
// 2026-12-09（本輪驗證發現、修正）：這三支函式原本讀economic_series/economic_values（FRED
// DGS3MO/DGS2/DGS5/DGS10/DGS30），但那張表沒有任何排程在更新（production_scheduler_runs裡
// 查不到任何job_id含fred或economic字樣），DGS10/DGS2/DGS30卡在2026-08-13不動，DGS3MO/DGS5
// 甚至完全沒有資料列——這正是殖利率曲線比較路由US市場永遠空白的根因。改成讀
// treasury_fiscal_observations（CLOUD_US_TREASURY_SYNC每天在維護、VERIFIED最新到
// 2026-12-06的那張表），metric_code格式是TREASURY_YIELD_<數字>_<MO|YR>。
export const US_TREASURY_TENORS: Readonly<Record<string, string>> = { "3M": "TREASURY_YIELD_3_MO", "2Y": "TREASURY_YIELD_2_YR", "5Y": "TREASURY_YIELD_5_YR", "10Y": "TREASURY_YIELD_10_YR", "30Y": "TREASURY_YIELD_30_YR" };

export async function getUsTreasuryLatestAndPrior(tenor: string): Promise<{ latestDate: string; latest: number; priorDate: string | null; prior: number | null } | null> {
  const metricCode = US_TREASURY_TENORS[tenor];
  if (!metricCode) return null;
  const rows = await prisma.$queryRawUnsafe<Array<{ date: Date; value: string }>>(
    `SELECT observation_date AS date, value::text AS value
       FROM treasury_fiscal_observations
      WHERE country = 'US' AND metric_code = $1
      ORDER BY observation_date DESC LIMIT 2`,
    metricCode,
  );
  if (!rows.length) return null;
  const [latest, prior] = rows;
  return {
    latestDate: latest.date.toISOString().slice(0, 10),
    latest: Number(latest.value),
    priorDate: prior ? prior.date.toISOString().slice(0, 10) : null,
    prior: prior ? Number(prior.value) : null,
  };
}

export async function getUsTreasuryHistory(tenor: string, sinceDate: string | null = null): Promise<GovernmentYieldHistoryPoint[]> {
  const metricCode = US_TREASURY_TENORS[tenor];
  if (!metricCode) return [];
  const rows = await prisma.$queryRawUnsafe<Array<{ date: Date; value: string }>>(
    `SELECT observation_date AS date, value::text AS value
       FROM treasury_fiscal_observations
      WHERE country = 'US' AND metric_code = $1
        AND ($2::date IS NULL OR observation_date >= $2::date)
      ORDER BY observation_date ASC`,
    metricCode, sinceDate,
  );
  return rows.map((r) => ({ date: r.date.toISOString().slice(0, 10), yield: Number(r.value) }));
}

/** 利差（bp）＝ (longYield - shortYield) * 100，兩邊必須是同一個資料日期才有意義，呼叫端自己
 * 保證傳進來的兩個值是同一天/同一月——這支函式本身只負責算數，不做日期比對。 */
export function computeSpreadBp(longYield: number, shortYield: number): number {
  return Math.round((longYield - shortYield) * 100);
}

/** 指定curve_code在「小於等於targetDate」裡最接近的那個curve_date，當天每個天期的殖利率
 * （殖利率曲線比較：跟歷史曲線比較時用，例如「1個月前」的完整曲線）。找不到資料時回傳null，
 * 不補造。 */
export async function getYieldCurveAtOrBefore(curveCode: string, targetDate: string): Promise<{ date: string; points: GovernmentYieldPoint[] } | null> {
  const curve = await prisma.$queryRawUnsafe<Array<{ curve_date: Date }>>(
    `SELECT curve_date FROM yield_curves WHERE curve_code = $1 AND curve_date <= $2::date ORDER BY curve_date DESC LIMIT 1`,
    curveCode, targetDate,
  );
  if (!curve.length) return null;
  const date = curve[0].curve_date.toISOString().slice(0, 10);
  const points = await prisma.$queryRawUnsafe<Array<{ tenor: string; yield: string }>>(
    `SELECT p.tenor, p.yield::text AS yield FROM yield_curve_points p
       JOIN yield_curves c ON c.id = p.curve_id
      WHERE c.curve_code = $1 AND c.curve_date = $2::date
      ORDER BY p.tenor_days NULLS LAST, p.tenor_months NULLS LAST, p.tenor`,
    curveCode, date,
  );
  return { date, points: points.map((p) => ({ tenor: p.tenor, yield: Number(p.yield) })) };
}

/** 美國公債：指定日期（或之前最近一筆）的完整天期曲線——跟yield_curves系統分開存放，另外寫
 * 一支對稱的版本，呼叫端不需要關心底層是哪張表。 */
export async function getUsTreasuryCurveAtOrBefore(targetDate: string): Promise<{ date: string; points: GovernmentYieldPoint[] } | null> {
  const dateRow = await prisma.$queryRawUnsafe<Array<{ date: Date }>>(
    `SELECT observation_date AS date FROM treasury_fiscal_observations
      WHERE country = 'US' AND metric_code = $1 AND observation_date <= $2::date ORDER BY observation_date DESC LIMIT 1`,
    US_TREASURY_TENORS["10Y"], targetDate,
  );
  if (!dateRow.length) return null;
  const date = dateRow[0].date.toISOString().slice(0, 10);
  const points: GovernmentYieldPoint[] = [];
  for (const [tenor, metricCode] of Object.entries(US_TREASURY_TENORS)) {
    const rows = await prisma.$queryRawUnsafe<Array<{ value: string }>>(
      `SELECT value::text AS value FROM treasury_fiscal_observations
        WHERE country = 'US' AND metric_code = $1 AND observation_date = $2::date`,
      metricCode, date,
    );
    if (rows.length) points.push({ tenor, yield: Number(rows[0].value) });
  }
  return { date, points };
}
