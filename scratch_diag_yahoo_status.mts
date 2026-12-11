// Read-only diagnostic: calls the exact same fetchQuoteSummary() used by
// CLOUD_YAHOO_FUNDAMENTALS_REFRESH, for a handful of real TW/US symbols, purely to observe the
// real HTTP status code behind the "OTHER" failure bucket. No DB writes anywhere in this script.
import { fetchQuoteSummary, newRateStats } from "./lib/yahoo/productSession";

const MODULES = ["summaryDetail", "financialData", "defaultKeyStatistics"];
const symbols = ["1101.TW", "1102.TW", "1103.TW", "1104.TW", "1108.TW", "1109.TW", "1110.TW", "1201.TW", "AAPL", "MSFT"];

async function main() {
  const stats = newRateStats();
  for (const symbol of symbols) {
    const result = await fetchQuoteSummary(symbol, MODULES, stats);
    console.log(symbol, "->", result ? "OK" : "FAILED", "lastFailure=", stats.lastFailure);
    await new Promise((r) => setTimeout(r, 400));
  }
  console.log(JSON.stringify(stats, null, 2));
}

main().catch((e) => { console.error(e); process.exit(1); });
