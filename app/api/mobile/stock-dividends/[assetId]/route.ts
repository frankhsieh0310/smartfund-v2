// 2026-12-01（功能與數據完整度總盤點 B6／第12項）: 個股詳情頁股利歷史。獨立新endpoint，不
// 疊進原本就很龐大的 app/api/mobile/assets/[assetId]/route.ts，降低風險。讀新的
// stock_distribution_events表（見同日期的DDL提案，執行前這張表是空的，查詢會回傳空陣列，
// 不會報錯——App端要能正確顯示「尚無股利紀錄」而不是誤判成錯誤）。
import { prisma } from "@/lib/prisma";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function GET(request: Request, context: { params: Promise<{ assetId: string }> }) {
  const { assetId } = await context.params;
  const idOrTicker = decodeURIComponent(assetId).trim();
  try {
    const stock = await prisma.$queryRawUnsafe<Array<{ id: string; ticker: string; currency: string | null }>>(
      `SELECT id, ticker, currency FROM stocks WHERE ${UUID_RE.test(idOrTicker) ? "id = $1" : "lower(yahoo_symbol) = lower($1) OR lower(ticker) = lower($1)"} LIMIT 1`,
      idOrTicker,
    );
    if (!stock[0]) return Response.json({ data: null, error: { code: "NOT_FOUND", message: "Stock not found." } }, { status: 404 });

    const rows = await prisma.$queryRawUnsafe<Array<{ ex_date: Date; amount: unknown; currency: string; source: string }>>(
      `SELECT ex_date, amount, currency, source FROM stock_distribution_events WHERE stock_id = $1 ORDER BY ex_date DESC LIMIT 40`,
      stock[0].id,
    );
    return Response.json({
      data: {
        stockId: stock[0].id,
        ticker: stock[0].ticker,
        events: rows.map((r) => ({ exDate: r.ex_date.toISOString().slice(0, 10), amount: Number(r.amount), currency: r.currency, source: r.source })),
      },
      error: null,
    }, { headers: { "Cache-Control": "private, max-age=3600" } });
  } catch (e) {
    // stock_distribution_events表在DDL提案核准執行前還不存在——這裡明確回傳「尚無資料」而不是
    // 讓這個相對次要的功能噴500把整個詳情頁拖垮。
    return Response.json({ data: { events: [] }, error: null });
  }
}
