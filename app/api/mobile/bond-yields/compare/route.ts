// 2026-12-04（使用者核准，全球公債殖利率第三層「殖利率曲線比較」頁）: 跨市場10年期歷史走勢
// （多線疊圖用）+ 單一市場殖利率曲線（含跟N個月前比較）+ 跨國利差。
import { getYieldHistory, getUsTreasuryHistory, getLatestYieldsByCurve, getYieldCurveAtOrBefore, getUsTreasuryCurveAtOrBefore, computeSpreadBp } from "@/lib/data-platform/web/governmentYieldService";

const headers = { "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" };
const CURVE_CODE: Readonly<Record<string, string>> = { JP: "JP_PAR_CONSTANT_MATURITY", DE: "DE_PAR_BENCHMARK_BUND", EA: "EA_ZERO_COUPON_SPOT_SVENSSON" };
const LABEL: Readonly<Record<string, string>> = { US: "美國", JP: "日本", DE: "德國", EA: "歐元區 AAA" };
const MARKETS = ["US", "JP", "DE", "EA"] as const;

function sinceDateForRange(range: string): string | null {
  const d = new Date();
  switch (range) {
    case "1m": d.setMonth(d.getMonth() - 1); break;
    case "3m": d.setMonth(d.getMonth() - 3); break;
    case "6m": d.setMonth(d.getMonth() - 6); break;
    case "1y": d.setFullYear(d.getFullYear() - 1); break;
    case "5y": d.setFullYear(d.getFullYear() - 5); break;
    default: return null;
  }
  return d.toISOString().slice(0, 10);
}

export async function GET(request: Request) {
  const url = new URL(request.url);
  const mode = url.searchParams.get("mode") ?? "history"; // "history" | "curve"
  const range = url.searchParams.get("range") ?? "3m";

  if (mode === "curve") {
    const market = (url.searchParams.get("market") ?? "US").toUpperCase();
    const monthsAgo = Number(url.searchParams.get("monthsAgo") ?? "1");
    const compareDate = new Date();
    compareDate.setMonth(compareDate.getMonth() - monthsAgo);
    const compareDateStr = compareDate.toISOString().slice(0, 10);

    const [latest, prior] = market === "US"
      ? await Promise.all([getUsTreasuryCurveAtOrBefore(new Date().toISOString().slice(0, 10)), getUsTreasuryCurveAtOrBefore(compareDateStr)])
      : CURVE_CODE[market]
        ? await Promise.all([getLatestYieldsByCurve(CURVE_CODE[market]).then((r) => (r.date ? { date: r.date, points: r.points } : null)), getYieldCurveAtOrBefore(CURVE_CODE[market], compareDateStr)])
        : [null, null];

    return Response.json({
      data: { market, label: LABEL[market] ?? market, latest, prior: prior && latest && prior.date === latest.date ? null : prior, monthsAgo },
      meta: { note: "殖利率曲線比較：最新一筆 vs N個月前最近一筆可取得的資料，兩者資料日期可能不同，各自標示實際日期。" },
    }, { headers });
  }

  // mode === "history"：跨市場10年期走勢比較（多線圖用）
  const sinceDate = sinceDateForRange(range);
  const series = await Promise.all(MARKETS.map(async (m) => {
    const points = m === "US" ? await getUsTreasuryHistory("10Y", sinceDate) : CURVE_CODE[m] ? await getYieldHistory(CURVE_CODE[m], "10Y", sinceDate) : [];
    return { market: m, label: LABEL[m], points };
  }));

  // 跨國利差（同天期、同資料日期，取各市場最新一筆共同可比對的日期——這裡用每個市場各自
  // 最新一筆，日期可能不同，前端/文案需要标示清楚，不是本程式硬湊同一天）。
  const latestByMarket = await Promise.all(MARKETS.map(async (m) => {
    const points = m === "US" ? await getUsTreasuryHistory("10Y", null) : CURVE_CODE[m] ? await getYieldHistory(CURVE_CODE[m], "10Y", null) : [];
    const last = points.at(-1);
    return { market: m, label: LABEL[m], date: last?.date ?? null, yield: last?.yield ?? null };
  }));
  const crossSpreads: Array<{ a: string; b: string; bp: number | null; sameDate: boolean }> = [];
  for (let i = 0; i < latestByMarket.length; i++) {
    for (let j = i + 1; j < latestByMarket.length; j++) {
      const a = latestByMarket[i], b = latestByMarket[j];
      if (a.yield === null || b.yield === null) continue;
      crossSpreads.push({ a: a.market, b: b.market, bp: computeSpreadBp(a.yield, b.yield), sameDate: a.date === b.date });
    }
  }

  return Response.json({
    data: { range, tenor: "10Y", series, crossSpreads, latestByMarket },
    meta: { note: "跨市場走勢比較固定為10年期；跨國利差為本程式計算，兩市場資料日期不同時會標示不同日。" },
  }, { headers });
}

export async function OPTIONS() { return new Response(null, { status: 204, headers }); }
