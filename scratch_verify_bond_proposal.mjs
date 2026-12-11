import pg from "pg";
import fs from "node:fs";
const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
await c.connect();
const results = JSON.parse(fs.readFileSync("scratch_bond_parse_results.json", "utf8"));
console.log("total:", results.length);

const ids = results.map((r) => r.id);
const r1 = await c.query(`SELECT count(*)::int AS n FROM holdings WHERE id = ANY($1::text[]) AND (coupon_rate IS NOT NULL OR maturity_date IS NOT NULL)`, [ids]);
console.log("already has a value (should be 0):", r1.rows[0].n);

const badCoupon = results.filter((r) => r.couponRate < 0 || r.couponRate > 25);
console.log("bad coupon range (should be 0):", badCoupon.length);

const r2 = await c.query(`SELECT count(*)::int AS n FROM holdings WHERE id = ANY($1::text[])`, [ids]);
console.log("ids that actually exist in holdings:", r2.rows[0].n, "(should equal total)");

await c.end();
