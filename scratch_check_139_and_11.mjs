import pg from "pg";
import fs from "node:fs";

function aggressiveKey(name) {
  return String(name ?? "")
    .normalize("NFKC")
    .replace(/[\s()（）\-－‐]/g, "")
    .replace(/臺/g, "台")
    .toLowerCase();
}

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
await c.connect();

const zero = JSON.parse(fs.readFileSync("./scratch_nocoded_zero.json", "utf8"));
const withData = JSON.parse(fs.readFileSync("./scratch_nocoded_withdata.json", "utf8"));
const matchResults = JSON.parse(fs.readFileSync("./scratch_234_match_results.json", "utf8"));
const matchedIds = new Set(matchResults.filter((r) => r.status === "UNIQUE_NAME_MATCH").map((r) => r.fundId));
const unmatchedZero = zero.filter((f) => !matchedIds.has(f.id));
console.log("unmatched-by-SITCA zero-history:", unmatchedZero.length, "withData:", withData.length);

const activeCoded = await c.query(`SELECT id, name, code FROM funds WHERE is_active = true AND code IS NOT NULL`);
const byKey = new Map();
for (const f of activeCoded.rows) {
  const k = aggressiveKey(f.name);
  if (!byKey.has(k)) byKey.set(k, []);
  byKey.get(k).push(f);
}

function checkGroup(label, list) {
  let unique = 0, ambiguous = 0, none = 0;
  const found = [];
  for (const f of list) {
    const k = aggressiveKey(f.name);
    const hits = byKey.get(k) ?? [];
    if (hits.length === 1) { unique++; found.push({ id: f.id, name: f.name, masterId: hits[0].id, masterName: hits[0].name, masterCode: hits[0].code }); }
    else if (hits.length > 1) ambiguous++;
    else none++;
  }
  console.log(label, { unique, ambiguous, none, total: list.length });
  return found;
}

const foundInUnmatched = checkGroup("139 unmatched-by-SITCA (aggressive dedup check)", unmatchedZero);
const foundInWithData = checkGroup("11 with-real-data (aggressive dedup check)", withData);

fs.writeFileSync("./scratch_139_hidden_dups.json", JSON.stringify(foundInUnmatched, null, 2));
fs.writeFileSync("./scratch_11_hidden_dups.json", JSON.stringify(foundInWithData, null, 2));
await c.end();
