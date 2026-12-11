import { syncGermanyGovernmentYield } from "./lib/cron/governmentYieldSync";
import { prisma } from "./lib/prisma";

async function main() {
  const result = await syncGermanyGovernmentYield();
  console.log(JSON.stringify(result, null, 2));
  await prisma.$disconnect();
}
main().catch((e) => { console.error(e); process.exit(1); });
