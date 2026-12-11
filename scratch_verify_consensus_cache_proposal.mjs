import pg from "pg";
const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
await c.connect();

const r = await c.query(`
  SELECT count(*)::int AS n FROM consensus_ai_cache
  WHERE reason = 'model produced no valid object'
    AND EXISTS (SELECT 1 FROM consensus_events e WHERE e.content_hash = consensus_ai_cache.content_hash AND e.extraction_version = consensus_ai_cache.extraction_version AND e.extraction_status = 'NEEDS_REVIEW')
`);
console.log("cache rows to clear (linked to a currently NEEDS_REVIEW event):", r.rows[0].n);

const r2 = await c.query(`SELECT count(*)::int AS n FROM consensus_ai_cache WHERE reason = 'model produced no valid object'`);
console.log("total cache rows with this reason (sanity bound):", r2.rows[0].n);

const r3 = await c.query(`SELECT count(*)::int AS n FROM consensus_events WHERE extraction_status = 'NEEDS_REVIEW'`);
console.log("total NEEDS_REVIEW events:", r3.rows[0].n);

await c.end();
