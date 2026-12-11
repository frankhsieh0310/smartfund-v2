import pg from "pg";
import fs from "node:fs";
const results = JSON.parse(fs.readFileSync("./scratch_95_collision_results.json", "utf8"));
const pairs = results.map((r) => ({ dupId: r.dupId, masterId: r.matches[0].id }));
fs.writeFileSync("./scratch_95_master_pairs.json", JSON.stringify(pairs, null, 2));

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
await c.connect();
const dupIds = pairs.map((p) => p.dupId);
const masterIds = pairs.map((p) => p.masterId);

const r0 = await c.query(`SELECT count(*)::int n FROM fund_history WHERE fund_id = ANY($1::text[])`, [dupIds]);
console.log("dup-side fund_history rows (should be 0):", r0.rows[0].n);

const r1 = await c.query(`SELECT count(*)::int n FROM holdings WHERE fund_id = ANY($1::text[])`, [dupIds]);
console.log("holdings referencing dup side:", r1.rows[0].n);
const r2 = await c.query(`SELECT count(*)::int n FROM fund_provider_mappings WHERE fund_id = ANY($1::text[])`, [dupIds]);
console.log("fund_provider_mappings referencing dup side:", r2.rows[0].n);
const r3 = await c.query(`SELECT count(*)::int n FROM fund_mappings WHERE fund_id = ANY($1::text[])`, [dupIds]);
console.log("fund_mappings referencing dup side:", r3.rows[0].n);
const r4 = await c.query(`SELECT count(*)::int n FROM fund_risk_metrics WHERE fund_id = ANY($1::text[])`, [dupIds]);
console.log("fund_risk_metrics referencing dup side:", r4.rows[0].n);

const r5 = await c.query(`SELECT count(*)::int n FROM funds WHERE id = ANY($1::text[]) AND is_active = true AND code IS NULL`, [dupIds]);
console.log("dup still active+codeless (sanity):", r5.rows[0].n, "/", dupIds.length);
const r6 = await c.query(`SELECT count(*)::int n FROM funds WHERE id = ANY($1::text[]) AND is_active = true AND code IS NOT NULL`, [masterIds]);
console.log("master still active+coded (sanity):", r6.rows[0].n, "/", masterIds.length);
await c.end();
