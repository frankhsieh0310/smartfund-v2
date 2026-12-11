import pg from "pg";
import fs from "node:fs";

const sql = fs.readFileSync("C:/Users/User/Desktop/tw-data-updater/review-output/2026-12-03_234檔無歷史基金_補SITCA代碼95檔_PROPOSAL.sql", "utf8");
const pairs = [...sql.matchAll(/\('([0-9a-f-]+)', '([0-9A-Z]+)'\)/g)].map((m) => ({ dupId: m[1], taxId: m[2] }));
console.log("pairs:", pairs.length);

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
await c.connect();

const results = [];
for (const p of pairs) {
  const r = await c.query(`SELECT id, name, is_active FROM funds WHERE code = $1`, [p.taxId]);
  const dup = await c.query(`SELECT name FROM funds WHERE id = $1`, [p.dupId]);
  results.push({ dupId: p.dupId, dupName: dup.rows[0]?.name, taxId: p.taxId, matches: r.rows });
}
const collisions = results.filter((r) => r.matches.length > 0);
const clean = results.filter((r) => r.matches.length === 0);
console.log("collisions (code already used):", collisions.length, "clean:", clean.length);
fs.writeFileSync("./scratch_95_collision_results.json", JSON.stringify(results, null, 2));
console.log(JSON.stringify(collisions.slice(0, 5), null, 2));
await c.end();
