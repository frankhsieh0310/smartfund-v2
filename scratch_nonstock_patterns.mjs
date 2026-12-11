import pg from "pg";
const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
await c.connect();

const queries = {
  FR_NX: `SELECT id, ticker, yahoo_symbol FROM stocks WHERE country='FR' AND is_active=true AND yahoo_symbol LIKE '%.NX'`,
  IT_TI: `SELECT id, ticker, yahoo_symbol FROM stocks WHERE country='IT' AND is_active=true AND yahoo_symbol LIKE '%.TI'`,
  CH_pattern: `SELECT id, ticker, yahoo_symbol FROM stocks WHERE country='CH' AND is_active=true AND (ticker ~ '^P[ZB][0-9]+$' OR ticker ~ '-USD$' OR ticker ~ '^HIL[0-9]+$')`,
  SE_pattern: `SELECT id, ticker, yahoo_symbol FROM stocks WHERE country='SE' AND is_active=true AND (ticker ~ '^(BEAR|BULL|MINI-[LS])-' OR ticker ~ '-(BTA|TR|UR)$' OR ticker ~ '^WEI[CS]' OR ticker ~ 'SHBX$' OR ticker ~ 'NDSX$')`,
};
for (const [k, sql] of Object.entries(queries)) {
  const r = await c.query(sql);
  console.log(k, "count:", r.rows.length);
}
// FR total & IT total for context
const frTotal = await c.query(`SELECT count(*)::int AS n FROM stocks WHERE country='FR' AND is_active=true`);
const itTotal = await c.query(`SELECT count(*)::int AS n FROM stocks WHERE country='IT' AND is_active=true`);
const chTotal = await c.query(`SELECT count(*)::int AS n FROM stocks WHERE country='CH' AND is_active=true`);
const seTotal = await c.query(`SELECT count(*)::int AS n FROM stocks WHERE country='SE' AND is_active=true`);
console.log("FR total active:", frTotal.rows[0].n, "IT total active:", itTotal.rows[0].n, "CH total active:", chTotal.rows[0].n, "SE total active:", seTotal.rows[0].n);

// any of these referenced by priority_universe / stock_security_links / fund holdings_by_master / reverse_current_positions?
const refCheck = async (ids) => {
  if (ids.length === 0) return { priority: 0, links: 0 };
  const p = await c.query(`SELECT count(*)::int AS n FROM priority_universe WHERE stock_id = ANY($1)`, [ids]);
  const l = await c.query(`SELECT count(*)::int AS n FROM stock_security_links WHERE stock_id = ANY($1)`, [ids]);
  return { priority: p.rows[0].n, links: l.rows[0].n };
};

for (const [k, sql] of Object.entries(queries)) {
  const r = await c.query(sql);
  const ids = r.rows.map((x) => x.id);
  const refs = await refCheck(ids);
  console.log(k, "refs:", refs);
}

await c.end();
