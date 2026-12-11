import { prisma } from "./lib/prisma";
import { computeMarketStructure, computeRelativeStrength, type PricePoint } from "./lib/cron/stockTechnicalDaily";

async function main() {
  const stock = await prisma.$queryRawUnsafe<{ id: string }[]>(`SELECT id FROM stocks WHERE yahoo_symbol = '2330.TW' LIMIT 1`);
  const stockId = stock[0]?.id;
  if (!stockId) throw new Error("2330.TW not found");
  const history = await prisma.$queryRawUnsafe<{ date: Date; high: string | null; low: string | null; close: string; volume: string | null }[]>(
    `SELECT date, high::text, low::text, close::text, volume::text FROM stock_history WHERE stock_id = $1 ORDER BY date ASC`,
    stockId,
  );
  const prices: PricePoint[] = history.map((h) => ({
    date: h.date, high: h.high !== null ? Number(h.high) : null, low: h.low !== null ? Number(h.low) : null,
    close: Number(h.close), volume: h.volume !== null ? Number(h.volume) : null,
  }));
  console.log("total bars:", prices.length, "latest date:", prices[prices.length - 1]?.date);
  const rows = computeMarketStructure(prices);
  const last30 = rows.slice(-30).map((r, idx) => ({
    date: prices[prices.length - 30 + idx]!.date.toISOString().slice(0, 10),
    close: prices[prices.length - 30 + idx]!.close,
    ...r,
  }));
  console.log(JSON.stringify(last30, null, 2));

  const bench = await prisma.$queryRawUnsafe<{ timestamp: Date; close: string }[]>(
    `SELECT timestamp, close::text FROM global_index_candles WHERE index_id = 'taiwan-weighted' AND interval = '1d' ORDER BY timestamp ASC`,
  );
  const benchMap = new Map(bench.map((b) => [b.timestamp.toISOString().slice(0, 10), Number(b.close)]));
  const rs = computeRelativeStrength(prices, benchMap);
  console.log("relative strength, last 5 days:", rs.slice(-5));
  await prisma.$disconnect();
}
main().catch((e) => { console.error(e); process.exit(1); });
