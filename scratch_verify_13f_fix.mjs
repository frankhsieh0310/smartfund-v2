import pg from "pg";
import crypto from "node:crypto";
const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
await c.connect();

await c.query("BEGIN");
try {
  await c.query(`CREATE TEMP TABLE tmp_filings (id uuid primary key, institution_id text, effective_version boolean, status text)`);
  await c.query(`CREATE TEMP TABLE tmp_snapshots (id uuid primary key, institution_id text, filing_id uuid)`);
  await c.query(`CREATE TEMP TABLE tmp_holdings (id uuid primary key, institution_id text, filing_id text, snapshot_id uuid, canonical_filing_id uuid)`);
  await c.query(`CREATE TEMP TABLE tmp_queue (id uuid primary key, holding_id uuid)`);

  const filingId = crypto.randomUUID(); // plain JS string, like the real route
  const snapshotId = crypto.randomUUID();

  // mirrors: INSERT INTO institutional_filings ... VALUES ($1::uuid, $2, ...)
  await c.query(`INSERT INTO tmp_filings (id, institution_id, effective_version, status) VALUES ($1::uuid, $2, true, 'FILED')`, [filingId, "inst-123"]);
  console.log("filings insert OK");

  // mirrors: UPDATE ... WHERE id = $1::uuid (using a string fetched back out, like priorEffective.id would be)
  const fetched = await c.query(`SELECT id::text AS id FROM tmp_filings LIMIT 1`);
  await c.query(`UPDATE tmp_filings SET status = 'SUPERSEDED' WHERE id = $1::uuid`, [fetched.rows[0].id]);
  console.log("update WHERE id=$1::uuid OK");

  // mirrors: INSERT INTO institutional_portfolio_snapshots ... VALUES ($1::uuid, $2, $3::uuid, ...)
  await c.query(`INSERT INTO tmp_snapshots (id, institution_id, filing_id) VALUES ($1::uuid, $2, $3::uuid)`, [snapshotId, "inst-123", filingId]);
  console.log("snapshots insert OK");

  // mirrors: INSERT INTO institutional_holdings ... VALUES (gen_random_uuid(), $1, $2, $8::uuid, $9::uuid)
  const holdingRes = await c.query(
    `INSERT INTO tmp_holdings (id, institution_id, filing_id, snapshot_id, canonical_filing_id) VALUES (gen_random_uuid(), $1, $2, $3::uuid, $4::uuid) RETURNING id`,
    ["inst-123", "ACCESSION-123", snapshotId, filingId],
  );
  console.log("holdings insert OK", holdingRes.rows[0]);

  // mirrors: INSERT INTO institutional_security_mapping_queue (id, holding_id, ...) SELECT gen_random_uuid(), h.id, ...
  await c.query(
    `INSERT INTO tmp_queue (id, holding_id) SELECT gen_random_uuid(), h.id FROM tmp_holdings h WHERE h.filing_id = $1`,
    ["ACCESSION-123"],
  );
  console.log("queue insert OK");

  const check = await c.query("SELECT * FROM tmp_queue");
  console.log("final queue rows:", check.rows);
} catch (e) {
  console.error("FAILED:", e.message);
} finally {
  await c.query("ROLLBACK");
  await c.end();
}
