import fs from "fs";
import { searchFundClearByName, fetchFundClearNavHistory } from "./lib/cloud-ingestion/fundClearNav.ts";
import { matchFundClearCandidate } from "./lib/cloud-ingestion/fundClearMatch.ts";

const all = JSON.parse(fs.readFileSync("./scratch_fundclear_batch_results.json", "utf8"));
const errIds = all.filter((x) => x.status === "ERROR").map((x) => x.id);
const funds = JSON.parse(fs.readFileSync("./scratch_remaining_funds.json", "utf8")).filter((f) => errIds.includes(f.id));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

for (const f of funds) {
  const log = (msg) => console.error(`${f.name}: ${msg}`);
  try {
    const core = f.name.replace(/[（(][^）)]*[）)]/g, "").replace(/[-－].*$/, "").trim();
    let hits = await searchFundClearByName(core);
    await sleep(2000);
    if (hits.length === 0 && core !== f.name) { hits = await searchFundClearByName(f.name); await sleep(2000); }
    if (hits.length === 0) { log("NO_SEARCH_HIT"); all[all.findIndex((x) => x.id === f.id)] = { id: f.id, name: f.name, status: "NO_SEARCH_HIT" }; continue; }
    const candidates = [];
    for (const h of hits) {
      try { const d = await fetchFundClearNavHistory(h.code); candidates.push({ code: h.code, detailName: d.name, points: d.points }); }
      catch (e) { log(`detail fail ${h.code}: ${e.message}`); }
      await sleep(2000);
    }
    const outcome = matchFundClearCandidate(f.name, candidates.map((c) => ({ code: c.code, detailName: c.detailName })));
    if (outcome.status !== "MATCHED") { log(outcome.status); all[all.findIndex((x) => x.id === f.id)] = { id: f.id, name: f.name, status: outcome.status, candidateCodes: hits.map((h) => h.code) }; continue; }
    const matched = candidates.find((c) => c.code === outcome.code);
    log(`MATCHED ${outcome.code} (${matched.points.length} points)`);
    all[all.findIndex((x) => x.id === f.id)] = { id: f.id, name: f.name, status: "MATCHED", code: outcome.code, detailName: matched.detailName, points: matched.points };
  } catch (e) {
    log(`ERROR ${e.message}`);
  }
  fs.writeFileSync("./scratch_fundclear_batch_results.json", JSON.stringify(all, null, 2));
}
console.error("retry done");
