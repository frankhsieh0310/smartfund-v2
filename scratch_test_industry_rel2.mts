import { prisma } from "./lib/prisma";
import { computeIndustryRelativeReturn } from "./lib/cron/stockTechnicalDaily";

async function main() {
  const [stock] = await prisma.$queryRawUnsafe<{ id: string; country: string; industry: string; latest_close: string; latest_date: Date }[]>(
    `SELECT id, country, industry, latest_close::text, latest_date FROM stocks WHERE yahoo_symbol = '2330.TW' LIMIT 1`,
  );
  console.log("stock:", stock);
  const asOf = stock.latest_date.toISOString().slice(0, 10);
  const r = await computeIndustryRelativeReturn(stock.id, stock.country, stock.industry, asOf, 20, Number(stock.latest_close));
  console.log("industryRelReturn20d:", r);

  // and a stock with no industry
  const [stock2] = await prisma.$queryRawUnsafe<{ id: string; country: string; industry: string | null; latest_close: string; latest_date: Date }[]>(
    `SELECT id, country, industry, latest_close::text, latest_date FROM stocks WHERE industry IS NULL AND is_active=true AND latest_close IS NOT NULL LIMIT 1`,
  );
  const r2 = await computeIndustryRelativeReturn(stock2.id, stock2.country, stock2.industry, stock2.latest_date.toISOString().slice(0, 10), 20, Number(stock2.latest_close));
  console.log("no-industry stock result (should be null):", r2);

  await prisma.$disconnect();
}
main().catch((e) => { console.error(e); process.exit(1); });
