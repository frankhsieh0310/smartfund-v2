import fs from "fs";
import { searchMoneydjByName, fetchMoneydjNav } from "./lib/cloud-ingestion/moneydjFundNav.ts";
import { matchMoneydjCandidate as matchFundClearCandidate } from "./lib/cloud-ingestion/moneydjMatch.ts";

const prior = JSON.parse(fs.readFileSync("./scratch_fundclear_batch_results.json", "utf8"));
const remaining = JSON.parse(fs.readFileSync("./scratch_remaining_funds.json", "utf8"));
const unresolvedIds = new Set(prior.filter((x) => x.status !== "MATCHED").map((x) => x.id));
let allFunds = remaining.filter((f) => unresolvedIds.has(f.id));

const outPath = "./scratch_moneydj_batch_results.json";
const results = fs.existsSync(outPath) ? JSON.parse(fs.readFileSync(outPath, "utf8")) : [];
const doneIds = new Set(results.map((r) => r.id));
const funds = allFunds.filter((f) => !doneIds.has(f.id));
console.error("funds to try via MoneyDJ:", funds.length, "(already done:", doneIds.size, ")");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const save = () => fs.writeFileSync(outPath, JSON.stringify(results, null, 2));
function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(`TIMEOUT_${label}`)), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

for (let i = 0; i < funds.length; i++) {
  const f = funds[i];
  const log = (msg) => console.error(`[${i + 1}/${funds.length}] ${f.name}: ${msg}`);
  try {
    const core = f.name.replace(/[（(][^）)]*[）)]/g, "").replace(/[-－].*$/, "").trim();
    let hits = await withTimeout(searchMoneydjByName(core), 45_000, "SEARCH");
    await sleep(2000);
    if (hits.length === 0 && core !== f.name) {
      hits = await withTimeout(searchMoneydjByName(f.name), 45_000, "SEARCH2");
      await sleep(2000);
    }
    if (hits.length === 0) {
      log("NO_SEARCH_HIT");
      results.push({ id: f.id, name: f.name, status: "NO_SEARCH_HIT" });
      save();
      continue;
    }
    const candidates = [];
    for (const h of hits) {
      try {
        const d = await withTimeout(fetchMoneydjNav(h.detailUrl), 45_000, "DETAIL");
        candidates.push({ code: h.detailUrl, detailName: d.name, points: d.points });
      } catch (e) {
        log(`detail fetch failed: ${e.message}`);
      }
      await sleep(2000);
    }
    if (candidates.length === 0) {
      log("NO_CANDIDATE_DETAIL_FETCHABLE");
      results.push({ id: f.id, name: f.name, status: "NO_SEARCH_HIT" });
      save();
      continue;
    }
    const outcome = matchFundClearCandidate(f.name, candidates.map((c) => ({ code: c.code, detailName: c.detailName })));
    if (outcome.status !== "MATCHED") {
      log(outcome.status);
      results.push({ id: f.id, name: f.name, status: outcome.status });
      save();
      continue;
    }
    const matched = candidates.find((c) => c.code === outcome.code);
    log(`MATCHED (${matched.points.length} points)`);
    results.push({ id: f.id, name: f.name, status: "MATCHED", detailUrl: outcome.code, detailName: matched.detailName, points: matched.points });
    save();
  } catch (e) {
    log(`ERROR ${e.message}`);
    results.push({ id: f.id, name: f.name, status: "ERROR", error: String(e.message || e) });
    save();
  }
}
console.error("DONE. total:", results.length);
process.exit(0);
