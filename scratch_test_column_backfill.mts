import { prisma } from "./lib/prisma";
import { findStaleTwStocks, refreshStockTechnical } from "./lib/cron/stockTechnicalDaily";

async function main() {
  const batch = await findStaleTwStocks(500, null);
  const target = batch.find((s) => s.id === "cc3a32e6-6770-4b5c-bbb1-c73eabf33290");
  console.log("2330.TW in candidate batch:", target);

  if (target) {
    const result = await refreshStockTechnical(target.id, target.latestTechnicalDate, false, target.needsColumnBackfill);
    console.log("dry-run (writeEnabled=false) result:", result);
  }
  await prisma.$disconnect();
}
main().catch((e) => { console.error(e); process.exit(1); });
