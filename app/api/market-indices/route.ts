import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";

// 2026-12-01（功能與數據完整度總盤點，技術決定第1項）: 原本讀 marketMaster（由已停擺的Railway
// market_index-production-daily寫入，8/18後沒再更新），改讀 global_index_candles /
// global_index_registry —— 這是still-alive的 yahoo-index cron 實際在寫的表，資料新到今天。
// global_index_snapshots本身沒有被populate（查過是空的），所以用candles取每個index最新一筆，
// 不是讀snapshots。輸出欄位名稱維持跟舊版一樣（identifier/name/latestDate/latestClose/
// provider/updatedAt），不改動呼叫端的contract。
export async function GET() {
  const data = await prisma.$queryRaw<
    Array<{ identifier: string; name: string; latestDate: Date | null; latestClose: unknown; provider: string | null; updatedAt: Date | null }>
  >`
    SELECT g.symbol AS identifier, g.name AS name, c.timestamp AS "latestDate", c.close AS "latestClose",
           c.source AS provider, c.ingested_at AS "updatedAt"
    FROM global_index_registry g
    JOIN LATERAL (
      SELECT close, timestamp, source, ingested_at
      FROM global_index_candles
      WHERE index_id = g.id
      ORDER BY timestamp DESC
      LIMIT 1
    ) c ON true
    WHERE g.active = true AND g.index_type = 'EQUITY_INDEX'
    ORDER BY g.symbol ASC
  `;
  return NextResponse.json({ data, total: data.length });
}
