import { prisma } from "./lib/prisma";
// access the non-exported function via require trick: re-implement call through refreshStockTechnical's module is simplest via dynamic import of internal — instead just call refreshStockTechnical in dry-run (writeEnabled=false) and inspect combined via console injection isn't exposed. Simplify: copy logic inline for a smoke test using exported helpers only.
import { computeMarketStructure, computeRelativeStrength } from "./lib/cron/stockTechnicalDaily";

async function main() {
  const [stock] = await prisma.$queryRawUnsafe<{ id: string; country: string; industry: string }[]>(
    `SELECT id, country, industry FROM stocks WHERE yahoo_symbol = '2330.TW' LIMIT 1`,
  );
  console.log("stock:", stock);
  const peers = await prisma.$queryRawUnsafe<{ id: string }[]>(
    `SELECT id FROM stocks WHERE country = $1 AND industry = $2 AND is_active = true AND id <> $3`,
    stock.country, stock.industry, stock.id,
  );
  console.log("peer count:", peers.length);
  await prisma.$disconnect();
}
main().catch((e) => { console.error(e); process.exit(1); });
