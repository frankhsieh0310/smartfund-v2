// Read-only sanity check for the new /api/mobile/bond-yields/compare route logic
// (not yet deployed), run directly against the production DB with a plain SELECT,
// mirroring getUsTreasuryHistory()/getYieldHistory() in lib/data-platform/web/governmentYieldService.ts.
import pg from "pg";

const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
await client.connect();

const us = await client.query(
  `SELECT v.date, v.value::text AS value
     FROM economic_values v
     JOIN economic_series s ON s.id = v.series_id
    WHERE s.series_id = 'DGS10' AND v.date >= $1
    ORDER BY v.date ASC`,
  [new Date(Date.now() - 90 * 86400000).toISOString().slice(0, 10)],
);
console.log("US DGS10 rows (90d):", us.rows.length, us.rows.slice(-3));

const de = await client.query(
  `SELECT p.observation_date AS date, p.yield::text AS value
     FROM yield_curve_points p
     JOIN yield_curves c ON c.id = p.curve_id
    WHERE c.curve_code = 'DE_PAR_BENCHMARK_BUND' AND p.tenor = '10Y' AND p.observation_date >= $1
    ORDER BY p.observation_date ASC`,
  [new Date(Date.now() - 90 * 86400000).toISOString().slice(0, 10)],
);
console.log("DE 10Y rows (90d):", de.rows.length, de.rows.slice(-3));

await client.end();
