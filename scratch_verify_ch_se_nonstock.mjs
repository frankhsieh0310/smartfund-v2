import { readFileSync, writeFileSync } from "node:fs";
import pg from "pg";

const client = new pg.Client({ connectionString: process.env.DATABASE_URL, statement_timeout: 30000 });
await client.connect();

async function staleList(country) {
  const r = await client.query(
    `SELECT id, ticker, yahoo_symbol FROM stocks WHERE country = $1 AND is_active = true AND latest_date < current_date - interval '30 days' ORDER BY ticker`,
    [country],
  );
  return r.rows;
}

async function checkYahoo(symbol) {
  await new Promise((r) => setTimeout(r, 700));
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?period1=1796000000&period2=1796700000&interval=1d`;
  try {
    const res = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(15000) });
    if (res.status === 429 || res.status === 403 || res.status === 401) return "RATE_LIMITED";
    const json = await res.json();
    return json?.chart?.result ? "OK" : "NOT_FOUND";
  } catch {
    return "ERROR";
  }
}

const results = { CH: [], SE: [] };
for (const country of ["CH", "SE"]) {
  const list = await staleList(country);
  console.log(country, "total stale candidates:", list.length);
  for (const row of list) {
    const status = await checkYahoo(row.yahoo_symbol);
    results[country].push({ id: row.id, ticker: row.ticker, yahoo_symbol: row.yahoo_symbol, yahooStatus: status });
    if (status === "RATE_LIMITED") {
      console.log("RATE LIMITED - stopping this country's sweep per the no-bypass rule");
      break;
    }
  }
}
writeFileSync("scratch_ch_se_nonstock_results.json", JSON.stringify(results, null, 2));
const chNotFound = results.CH.filter((r) => r.yahooStatus === "NOT_FOUND").length;
const seNotFound = results.SE.filter((r) => r.yahooStatus === "NOT_FOUND").length;
console.log("CH: total", results.CH.length, "NOT_FOUND (likely non-stock)", chNotFound);
console.log("SE: total", results.SE.length, "NOT_FOUND (likely non-stock)", seNotFound);
await client.end();
