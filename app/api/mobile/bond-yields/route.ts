// 2026-12-04（使用者核准，全球公債殖利率頁面第一層）: 總覽——每日市場(美國/日本/德國/歐元區AAA)
// 目前選定天期的最新值+bp變化，加上法義西每月10年期資料。不做任何投資建議文字、不做排名，
// 固定市場順序交給前端。
import { getLatestYieldsByCurve, getLatestAndPriorYield, getUsTreasuryLatestAndPrior, computeSpreadBp, US_TREASURY_TENORS } from "@/lib/data-platform/web/governmentYieldService";

const headers = { "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" };

const DAILY_MARKETS = [
  { market: "US", label: "美國", flag: "🇺🇸" },
  { market: "JP", label: "日本", flag: "🇯🇵", curveCode: "JP_PAR_CONSTANT_MATURITY" },
  { market: "DE", label: "德國", flag: "🇩🇪", curveCode: "DE_PAR_BENCHMARK_BUND" },
  { market: "EA", label: "歐元區 AAA", flag: "🇪🇺", curveCode: "EA_ZERO_COUPON_SPOT_SVENSSON" },
] as const;

const MONTHLY_MARKETS = [
  { market: "FR", label: "法國", flag: "🇫🇷", curveCode: "FR_PAR_CONVERGENCE_10Y_MONTHLY" },
  { market: "IT", label: "義大利", flag: "🇮🇹", curveCode: "IT_PAR_CONVERGENCE_10Y_MONTHLY" },
  { market: "ES", label: "西班牙", flag: "🇪🇸", curveCode: "ES_PAR_CONVERGENCE_10Y_MONTHLY" },
] as const;

const US_SOURCE = "FRED (U.S. Treasury Daily Yield Curve Rates)";
const DAILY_TENORS = ["2Y", "5Y", "10Y", "30Y"] as const;

export async function GET(request: Request) {
  const url = new URL(request.url);
  const tenor = (url.searchParams.get("tenor") ?? "10Y") as (typeof DAILY_TENORS)[number];
  if (!DAILY_TENORS.includes(tenor)) {
    return Response.json({ data: null, meta: { error: "INVALID_TENOR", allowed: DAILY_TENORS } }, { status: 400, headers });
  }

  const daily = await Promise.all(DAILY_MARKETS.map(async (m) => {
    if (m.market === "US") {
      const r = await getUsTreasuryLatestAndPrior(tenor);
      if (!r) return { market: m.market, label: m.label, flag: m.flag, available: false };
      return {
        market: m.market, label: m.label, flag: m.flag, available: true,
        date: r.latestDate, yield: r.latest,
        changeBp: r.prior !== null ? computeSpreadBp(r.latest, r.prior) : null,
        source: US_SOURCE,
      };
    }
    const r = await getLatestAndPriorYield(m.curveCode, tenor);
    if (!r) return { market: m.market, label: m.label, flag: m.flag, available: false };
    return {
      market: m.market, label: m.label, flag: m.flag, available: true,
      date: r.latestDate, yield: r.latest,
      changeBp: r.prior !== null ? computeSpreadBp(r.latest, r.prior) : null,
      source: m.curveCode,
    };
  }));

  const monthly = await Promise.all(MONTHLY_MARKETS.map(async (m) => {
    const r = await getLatestAndPriorYield(m.curveCode, "10Y");
    if (!r) return { market: m.market, label: m.label, flag: m.flag, available: false };
    return {
      market: m.market, label: m.label, flag: m.flag, available: true,
      // 月資料的observation_date存成「該月最後一天」，畫面要顯示成"YYYY年MM月"不是完整日期。
      yearMonth: r.latestDate.slice(0, 7), yield: r.latest,
      changeBp: r.prior !== null ? computeSpreadBp(r.latest, r.prior) : null,
      source: "ECB IRS (Long-term interest rate for convergence purposes)",
    };
  }));

  return Response.json({
    data: { tenor, daily, monthly, availableTenors: DAILY_TENORS, usTenorsAvailable: Object.keys(US_TREASURY_TENORS) },
    meta: { note: "每日資料變化為相較前一筆有效每日觀測值；每月資料變化為相較前一筆月度觀測值，皆為官方公布數值，非本程式推算。" },
  }, { headers });
}

export async function OPTIONS() { return new Response(null, { status: 204, headers }); }
