import pg from "pg";
import fs from "node:fs";
const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
await c.connect();

const consistent = JSON.parse(fs.readFileSync("scratch_dup_fund_consistent.json", "utf8"));
const dupIds = consistent.map((d) => d.dupId);
const masterIds = consistent.map((d) => d.masterId);

console.log("total pairs:", consistent.length);

const r1 = await c.query(`SELECT count(*)::int AS n FROM funds WHERE id = ANY($1::text[]) AND is_active = true AND code IS NULL`, [dupIds]);
console.log("dup_ids currently active+codeless:", r1.rows[0].n, "(should equal total pairs)");

const r2 = await c.query(`SELECT count(*)::int AS n FROM funds WHERE id = ANY($1::text[]) AND is_active = true AND code IS NOT NULL`, [masterIds]);
console.log("master_ids currently active+coded:", r2.rows[0].n, "(should equal total pairs)");

const overlapCheck = new Set(dupIds).size === dupIds.length;
console.log("dup_ids all unique:", overlapCheck);
const masterIsDup = masterIds.filter((m) => dupIds.includes(m));
console.log("master_ids that are also someone's dup_id (should be 0):", masterIsDup.length);

const r3 = await c.query(`SELECT count(*)::int AS n FROM holdings WHERE fund_id = ANY($1::text[])`, [dupIds]);
console.log("holdings rows that would be redirected:", r3.rows[0].n);

await c.end();
