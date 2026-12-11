import pg from "pg";
import fs from "fs";

const zero = JSON.parse(fs.readFileSync("./scratch_nocoded_zero.json", "utf8"));
const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
await client.connect();

const ids = zero.map((f) => f.id);
const { rows } = await client.query(
  `SELECT id, name, is_active, (SELECT COUNT(*) FROM fund_history h WHERE h.fund_id = f.id) AS hist_count
     FROM funds f WHERE id = ANY($1::text[])`,
  [ids],
);
const byId = new Map(rows.map((r) => [r.id, r]));
const remaining = zero.filter((f) => {
  const r = byId.get(f.id);
  if (!r) return false; // deleted/merged away entirely
  if (!r.is_active) return false; // superseded in the 100-fund merge
  if (Number(r.hist_count) > 0) return false; // already has history (the 4 matched funds)
  return true;
});
console.error("original 234:", zero.length, "remaining to try:", remaining.length);
fs.writeFileSync("./scratch_remaining_funds.json", JSON.stringify(remaining, null, 2));
await client.end();
