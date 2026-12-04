// 2026-12-04（使用者核准，全球公債殖利率頁面第二層）: 單一市場詳情——各天期最新值(同一資料
// 日期)、長短天期利差(本程式計算)、歷史走勢。法義西只回傳10Y月度資料，不湊其他天期。
import {
  getLatestYieldsByCurve, getYieldHistory, getUsTreasuryLatestAndPrior, getUsTreasuryHistory,
  computeSpreadBp, US_TREASURY_TENORS,
} from "@/lib/data-platform/web/governmentYieldService";

const headers = { "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" };

const DAILY_CURVE_CODE: Readonly<Record<string, string>> = {
  JP: "JP_PAR_CONSTANT_MATURITY", DE: "DE_PAR_BENCHMARK_BUND", EA: "EA_ZERO_COUPON_SPOT_SVENSSON",
};
const MONTHLY_CURVE_CODE: Readonly<Record<string, string>> = {
  FR: "FR_PAR_CONVERGENCE_10Y_MONTHLY", IT: "IT_PAR_CONVERGENCE_10Y_MONTHLY", ES: "ES_PAR_CONVERGENCE_10Y_MONTHLY",
};
const LABEL: Readonly<Record<string, string>> = { US: "美國", JP: "日本", DE: "德國", EA: "歐元區 AAA", FR: "法國", IT: "義大利", ES: "西班牙" };

function sinceDateForRange(range: string): string | null {
  const now = new Date();
  const d = new Date(now);
  switch (range) {
    case "1m": d.setMonth(d.getMonth() - 1); break;
    case "3m": d.setMonth(d.getMonth() - 3); break;
    case "6m": d.setMonth(d.getMonth() - 6); break;
    case "1y": d.setFullYear(d.getFullYear() - 1); break;
    case "3y": d.setFullYear(d.getFullYear() - 3); break;
    case "5y": d.setFullYear(d.getFullYear() - 5); break;
    default: return null;
  }
  return d.toISOString().slice(0, 10);
}

export async function GET(request: Request, context: { params: Promise<{ market: string }> }) {
  const { market: marketRaw } = await context.params;
  const market = marketRaw.toUpperCase();
  const url = new URL(request.url);
  const range = url.searchParams.get("range") ?? "3m";
  const historyTenor = url.searchParams.get("tenor") ?? "10Y";
  const sinceDate = sinceDateForRange(range);
  const label = LABEL[market];
  if (!label) return Response.json({ data: null, meta: { error: "UNKNOWN_MARKET" } }, { status: 404, headers });

  if (MONTHLY_CURVE_CODE[market]) {
    const curveCode = MONTHLY_CURVE_CODE[market];
    const [latest, history] = await Promise.all([
      getLatestYieldsByCurve(curveCode),
      getYieldHistory(curveCode, "10Y", null), // 月資料本來就不多，固定回傳全部歷史交給前端自己切
    ]);
    const point10y = latest.points.find((p) => p.tenor === "10Y") ?? null;
    return Response.json({
      data: {
        market, label, frequency: "monthly",
        latest: latest.date ? { yearMonth: latest.date.slice(0, 7), yield: point10y?.yield ?? null } : null,
        history: history.map((h) => ({ yearMonth: h.date.slice(0, 7), yield: h.yield })),
        source: "ECB IRS (Long-term interest rate for convergence purposes, 10Y)",
      },
      meta: { note: "本市場只有每月10年期資料，非每日市場報價，不提供殖利率曲線。" },
    }, { headers });
  }

  const isUs = market === "US";
  const tenors = isUs ? Object.keys(US_TREASURY_TENORS) : null;
  const curveCode = DAILY_CURVE_CODE[market];
  const latestPoints = isUs
    ? await Promise.all(Object.keys(US_TREASURY_TENORS).map(async (t) => {
        const r = await getUsTreasuryLatestAndPrior(t);
        return r ? { tenor: t, yield: r.latest, date: r.latestDate, changeBp: r.prior !== null ? computeSpreadBp(r.latest, r.prior) : null } : { tenor: t, yield: null, date: null, changeBp: null };
      }))
    : curveCode
      ? (await getLatestYieldsByCurve(curveCode)).points.map((p) => ({ tenor: p.tenor, yield: p.yield, date: null as string | null, changeBp: null as number | null }))
      : [];
  // 確保所有天期都用同一個資料日期（design要求：長短天期利差必須同一資料日期才算）。
  const commonDate = isUs ? (latestPoints.find((p) => p.date)?.date ?? null) : (await getLatestYieldsByCurve(curveCode ?? "")).date;
  const byTenor = new Map(latestPoints.map((p) => [p.tenor, p.yield]));
  const get = (t: string) => byTenor.get(t) ?? null;

  const spreads: Array<{ label: string; bp: number | null; note: string }> = [];
  if (get("10Y") !== null && get("2Y") !== null) {
    const bp = computeSpreadBp(get("10Y")!, get("2Y")!);
    spreads.push({ label: "10年－2年", bp, note: bp > 0 ? "長期利率較高" : bp < 0 ? "長期利率較低" : "長短期利率相同" });
  }
  if (isUs && get("10Y") !== null && get("3M") !== null) {
    const bp = computeSpreadBp(get("10Y")!, get("3M")!);
    spreads.push({ label: "10年－3個月", bp, note: bp > 0 ? "長期利率較高" : bp < 0 ? "長期利率較低" : "長短期利率相同" });
  }
  if (get("30Y") !== null && get("10Y") !== null) {
    const bp = computeSpreadBp(get("30Y")!, get("10Y")!);
    spreads.push({ label: "30年－10年", bp, note: bp > 0 ? "長期利率較高" : bp < 0 ? "長期利率較低" : "長短期利率相同" });
  }

  const history = isUs
    ? await getUsTreasuryHistory(historyTenor, sinceDate)
    : curveCode ? await getYieldHistory(curveCode, historyTenor, sinceDate) : [];

  return Response.json({
    data: {
      market, label, frequency: "daily", date: commonDate,
      tenors: latestPoints.map((p) => ({ tenor: p.tenor, yield: p.yield, changeBp: "changeBp" in p ? p.changeBp : null })),
      spreads: spreads.map((s) => ({ ...s, computedBy: "本程式計算" })),
      history: { tenor: historyTenor, range, points: history },
      source: isUs ? US_SOURCE_LABEL(market) : curveCode,
    },
    meta: { note: "利差使用同一資料日期的兩個天期計算，標示為本程式計算。" },
  }, { headers });
}

function US_SOURCE_LABEL(market: string): string {
  return market === "US" ? "FRED (U.S. Treasury Daily Yield Curve Rates)" : market;
}

export async function OPTIONS() { return new Response(null, { status: 204, headers }); }
