import pg from "pg";
import fs from "node:fs";
const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
await c.connect();
const all = JSON.parse(fs.readFileSync("./scratch_dup_fund_inconsistent.json", "utf8"));
const pairs = all.filter((r) => r.reason === "NO_OVERLAPPING_DATES");
console.log("pairs:", pairs.length);

const dupIds = pairs.map((p) => p.dupId);
const r1 = await c.query(`SELECT count(*)::int n FROM holdings WHERE fund_id = ANY($1::text[])`, [dupIds]);
console.log("holdings referencing dup side:", r1.rows[0].n);

const r2 = await c.query(`SELECT count(*)::int n FROM funds WHERE id = ANY($1::text[]) AND is_active = true AND code IS NULL`, [dupIds]);
console.log("still active+codeless (precheck sanity):", r2.rows[0].n, "/", dupIds.length);

const masterIds = pairs.map((p) => p.masterId);
const r3 = await c.query(`SELECT count(*)::int n FROM funds WHERE id = ANY($1::text[]) AND is_active = true AND code IS NOT NULL`, [masterIds]);
console.log("masters still active+coded (precheck sanity):", r3.rows[0].n, "/", masterIds.length);

// 其他可能參照dup_id的表（跟571那批提案一樣的四個關聯表）
for (const tbl of ["fund_provider_mappings", "fund_mappings", "fund_risk_metrics"]) {
  try {
    const r = await c.query(`SELECT count(*)::int n FROM ${tbl} WHERE fund_id = ANY($1::text[])`, [dupIds]);
    console.log(`${tbl} referencing dup side:`, r.rows[0].n);
  } catch (e) { console.log(tbl, "error", e.message); }
}

fs.writeFileSync("./scratch_32_pairs.json", JSON.stringify(pairs.map((p) => ({ dupId: p.dupId, masterId: p.masterId })), null, 2));
await c.end();
