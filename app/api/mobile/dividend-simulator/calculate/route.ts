// 配息試算 2.0 — 計算 API。
//
// POST body:
//   { goalTwd: string, products: [{ productId: string, productType: "ETF"|"FUND", percent?: string }] }
// 只有一檔商品時視為「單檔比較」（畫面4）；percent 全部省略或只有一檔時不需要配置比例。
// 兩檔以上且每一檔都帶 percent 且總和為 100 時，才會額外回傳 monthlyTotals / totalCapitalTwd
// （組合計算，畫面6/7）。比例不足或超過 100 時，products 仍逐檔獨立試算（畫面5「獨立比較」），
// 但不會產生組合彙總數字 —— 對應設計文件「比例合計必須等於100%才能產生完整組合結果」。
//
// 這個路由不自行判斷股票下市/分割資料來源，也不新增 cron；純粹讀取既有資料表計算，是唯讀
// SELECT 疊加記憶體內計算，沒有任何 DB 寫入。
import { Prisma } from "@prisma/client";
import { resolveObservationPeriod } from "@/lib/dividend-calculator/period";
import { loadProductRawInput, fxRateProvider } from "@/lib/dividend-calculator/dataAccess";
import { calculatePortfolio } from "@/lib/dividend-calculator/engine";
import type { AllocationInput, ProductType } from "@/lib/dividend-calculator/types";

const headers = { "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" };

type RequestProduct = { productId: string; productType: ProductType; percent?: string };

export async function OPTIONS() {
  return new Response(null, { status: 204, headers });
}

export async function POST(req: Request) {
  let body: { goalTwd?: string; products?: RequestProduct[] };
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: "INVALID_JSON" }, { status: 400, headers });
  }

  const goalTwd = typeof body.goalTwd === "string" ? body.goalTwd : String(body.goalTwd ?? "");
  let goalDecimal: Prisma.Decimal;
  try {
    goalDecimal = new Prisma.Decimal(goalTwd);
  } catch {
    return Response.json({ error: "INVALID_GOAL", message: "年度目標配息必須是數字" }, { status: 400, headers });
  }
  if (!goalDecimal.greaterThan(0)) {
    return Response.json({ error: "INVALID_GOAL", message: "請輸入大於0的金額" }, { status: 400, headers });
  }

  const products = Array.isArray(body.products) ? body.products : [];
  if (products.length === 0) {
    return Response.json({ error: "NO_PRODUCTS", message: "請至少選擇一檔ETF或基金" }, { status: 400, headers });
  }

  const period = resolveObservationPeriod();

  const rawInputs = await Promise.all(
    products.map((p) => loadProductRawInput(p.productType, p.productId, period)),
  );
  const missing = products.filter((_, i) => rawInputs[i] === null);
  if (missing.length > 0) {
    return Response.json(
      { error: "PRODUCT_NOT_FOUND", message: "找不到商品", productIds: missing.map((p) => p.productId) },
      { status: 404, headers },
    );
  }

  const allocations: AllocationInput[] = products
    .filter((p) => typeof p.percent === "string")
    .map((p) => ({ productId: p.productId, percent: p.percent as string }));

  const result = await calculatePortfolio(
    rawInputs.filter((r): r is NonNullable<typeof r> => r !== null),
    allocations,
    goalDecimal.toString(),
    period,
    fxRateProvider,
  );

  return Response.json({ data: result, meta: { calculatedAt: result.calculatedAt, source: "本程式計算", productCount: products.length } }, { headers });
}
