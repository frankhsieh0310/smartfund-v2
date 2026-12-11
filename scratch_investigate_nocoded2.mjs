import pg from "pg";
import fs from "node:fs";
const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
await c.connect();
const withZero = JSON.parse(fs.readFileSync("./scratch_nocoded_zero.json", "utf8"));
const withData = JSON.parse(fs.readFileSync("./scratch_nocoded_withdata.json", "utf8"));
console.log("zero:", withZero.length, "withData:", withData.length);

const ids = withZero.map((f) => f.id);
const r2 = await c.query(
  `SELECT tpc.status, count(*)::int AS n FROM tw_purchasable_classification tpc
   WHERE tpc.asset_id = ANY($1::text[]) AND tpc.asset_type = 'FUND' GROUP BY tpc.status`,
  [ids],
);
console.log("zero-history classification status breakdown:", JSON.stringify(r2.rows));

const r3 = await c.query(`SELECT count(*)::int AS n FROM funds WHERE id = ANY($1::text[])`, [ids]);
console.log("zero-history funds row still exists:", JSON.stringify(r3.rows));

const r4 = await c.query(`SELECT MIN(created_at)::text AS min_c, MAX(created_at)::text AS max_c FROM funds WHERE id = ANY($1::text[])`, [ids]);
console.log("created_at range:", JSON.stringify(r4.rows));

// 看這234筆有沒有一個共同的建立批次/來源欄位可以解釋為什麼從沒跑過排程
const r5 = await c.query(`SELECT * FROM funds WHERE id = $1`, [withZero[0].id]);
console.log("sample row (all columns):", JSON.stringify(r5.rows[0], null, 2));

// with-data的11筆看一下實際內容，判斷是不是真的獨立基金（沒有重複問題）
console.log("with-data sample:", JSON.stringify(withData.slice(0, 5), null, 2));

await c.end();
