import pg from "pg";
const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
await c.connect();
const r = await c.query(
  `SELECT job_id, status, attempted, completed, failed, error, started_at
   FROM production_scheduler_runs WHERE job_id LIKE 'ISSUER_MONTHLY_HOLDINGS:Cathay%' ORDER BY started_at DESC LIMIT 10`,
);
console.log(JSON.stringify(r.rows, null, 2));
const r2 = await c.query(
  `SELECT DISTINCT job_id FROM production_scheduler_runs WHERE job_id LIKE 'ISSUER_MONTHLY_HOLDINGS%' ORDER BY job_id`,
);
console.log("all issuer job ids seen:", r2.rows.map((x) => x.job_id));
await c.end();
