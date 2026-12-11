import pg from "pg";
const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
await client.connect();
const { rows } = await client.query(`
  SELECT f.id, f.name
    FROM funds f
   WHERE f.is_active = true
     AND NOT EXISTS (SELECT 1 FROM fund_history h WHERE h.fund_id = f.id)
   ORDER BY f.name
`);
console.log(JSON.stringify(rows));
console.error("count:", rows.length);
await client.end();
