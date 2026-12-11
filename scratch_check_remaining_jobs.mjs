import pg from "pg";
const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
await c.connect();
const jobs = ["MONEYDJ_MAPPING_BACKFILL", "FUND_YAHOO_MAPPING_BACKFILL", "CLOUD_GLOBAL_PE_RECOMPUTE", "YAHOO_TW_DIVIDEND_YIELD", "OFFSHORE_TW_HOLDING_SYNC", "CLOUD_CONSENSUS_REPROCESS", "switzerland-yahoo-daily", "france-yahoo-daily"];
for (const job of jobs) {
  const r = await c.query(
    `SELECT status, attempted, completed, failed, error, started_at FROM production_scheduler_runs WHERE job_id = $1 ORDER BY started_at DESC LIMIT 3`,
    [job],
  );
  console.log("===", job, "===", r.rows.length, "rows found");
  console.log(JSON.stringify(r.rows, null, 2));
}
await c.end();
