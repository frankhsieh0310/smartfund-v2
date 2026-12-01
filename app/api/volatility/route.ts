import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";

// 2026-12-01（功能與數據完整度總盤點，技術決定第1項）: 同 app/api/market-indices/route.ts 的
// 說明——原本讀的marketMaster（volatility-production-daily寫的）已停擺，改讀還在正常運作的
// global_index_candles/global_index_registry。index_type='VOLATILITY_INDEX'篩選，JOIN LATERAL
// 取每個index最新一筆candle；registry裡有幾筆舊的volidx:cboe:*重複ID（例如symbol="VIX"）
// 從來沒有candle資料（是舊版Railway服務當初seed的，從未真正抓到過），INNER JOIN LATERAL會
// 自然把這些沒有candle的排除，只留下真的有資料的（例如symbol="^VIX"）。
export async function GET() {
  const data = await prisma.$queryRaw<
    Array<{ identifier: string; name: string; latestDate: Date | null; latestValue: unknown; provider: string | null; updatedAt: Date | null }>
  >`
    SELECT g.symbol AS identifier, g.name AS name, c.timestamp AS "latestDate", c.close AS "latestValue",
           c.source AS provider, c.ingested_at AS "updatedAt"
    FROM global_index_registry g
    JOIN LATERAL (
      SELECT close, timestamp, source, ingested_at
      FROM global_index_candles
      WHERE index_id = g.id
      ORDER BY timestamp DESC
      LIMIT 1
    ) c ON true
    WHERE g.active = true AND g.index_type = 'VOLATILITY_INDEX'
    ORDER BY g.symbol ASC
  `;
  return NextResponse.json({ data, total: data.length });
}
