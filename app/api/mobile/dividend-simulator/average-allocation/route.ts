// 配息試算 2.0 — 「平均分擔」快捷操作的伺服端等價實作（供非 JS/TS 的行動端呼叫；JS/TS
// 前端若同一個 monorepo 也可以直接 import lib/dividend-calculator/engine.ts 的
// computeAverageAllocation()）。
//
// 設計文件明文：平均分擔「必須由使用者主動點擊，不自動套用」——這個端點只回傳計算結果，
// 由前端自行決定何時呼叫（使用者點擊按鈕時），絕不在試算流程中被動觸發。
import { computeAverageAllocation } from "@/lib/dividend-calculator/engine";

const headers = { "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" };

export async function OPTIONS() {
  return new Response(null, { status: 204, headers });
}

export async function POST(req: Request) {
  let body: { productIds?: string[] };
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: "INVALID_JSON" }, { status: 400, headers });
  }
  const productIds = Array.isArray(body.productIds) ? body.productIds : [];
  if (productIds.length === 0) {
    return Response.json({ error: "NO_PRODUCTS" }, { status: 400, headers });
  }
  const allocations = computeAverageAllocation(productIds);
  return Response.json({ data: { allocations }, meta: { source: "本程式計算" } }, { headers });
}
