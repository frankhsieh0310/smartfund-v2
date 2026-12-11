import pg from "pg";
import fs from "node:fs";
const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
await c.connect();

const nocoded = JSON.parse(fs.readFileSync("./scratch_dup_fund_nocoded.json", "utf8"));
const withZero = [];
const withData = [];
for (const f of nocoded) {
  const r = await c.query(`SELECT count(*)::int AS n FROM fund_history WHERE fund_id = $1`, [f.id]);
  if (r.rows[0].n === 0) withZero.push(f);
  else withData.push({ ...f, rowCount: r.rows[0].n });
}
console.log("zero-history:", withZero.length, "with-data:", withData.length);
fs.writeFileSync("./scratch_nocoded_zero.json", JSON.stringify(withZero, null, 2));
fs.writeFileSync("./scratch_nocoded_withdata.json", JSON.stringify(withData, null, 2));

// 查零資料那組的狀態分布跟建立時間，看是不是「從一開始就沒被排程處理過」
const ids = withZero.map((f) => f.id);
if (ids.length) {
  const r2 = await c.query(
    `SELECT tpc.status, count(*)::int AS n FROM tw_purchasable_classification tpc
     WHERE tpc.asset_id = ANY($1::text[]) AND tpc.asset_type = 'FUND' GROUP BY tpc.status`,
    [ids],
  );
  console.log("zero-history classification status breakdown:", JSON.stringify(r2.rows));
  const r3 = await c.query(`SELECT count(*)::int AS n FROM funds WHERE id = ANY($1::uuid[])`, [ids]);
  console.log("zero-history funds row exists:", JSON.stringify(r3.rows));
}

await c.end();
