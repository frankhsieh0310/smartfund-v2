import pg from "pg";
const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
await c.connect();
const r = await c.query("SELECT column_name FROM information_schema.columns WHERE table_name='fund_share_classes'");
console.log(r.rows.map((x) => x.column_name));

const dup = await c.query(`
  SELECT count(*)::int AS n
  FROM funds a
  JOIN funds b ON b.name = a.name AND b.code IS NOT NULL AND b.id != a.id
  WHERE a.is_active = true AND a.code IS NULL AND a.currency = 'TWD'
`);
console.log("exact name collisions with coded funds:", dup.rows[0].n);

const sample = await c.query(`
  SELECT f.id, f.name, f.code
  FROM funds f
  WHERE f.is_active = true AND f.code IS NULL AND f.currency = 'TWD'
  ORDER BY f.name LIMIT 15
`);
console.log(JSON.stringify(sample.rows, null, 2));
await c.end();
