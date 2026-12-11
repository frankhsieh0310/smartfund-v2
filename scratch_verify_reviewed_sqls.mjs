import pg from "pg";
const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
await c.connect();

async function check(label, sql) {
  try {
    const r = await c.query(sql);
    console.log(label, "->", JSON.stringify(r.rows[0]));
  } catch (e) {
    console.log(label, "-> ERROR", e.message);
  }
}

await check("forum_suspensions table + RLS", `SELECT (SELECT count(*) FROM information_schema.tables WHERE table_name='forum_suspensions') AS table_exists, (SELECT relrowsecurity FROM pg_class WHERE relname='forum_suspensions') AS rls_enabled`);
await check("stock_technical.volume_ma20 / obv", `SELECT count(*) FILTER (WHERE column_name='volume_ma20') AS vol_ma20, count(*) FILTER (WHERE column_name='obv') AS obv FROM information_schema.columns WHERE table_name='stock_technical'`);
await check("stock_technical.market_structure / relative_strength", `SELECT count(*) FILTER (WHERE column_name='market_structure') AS ms, count(*) FILTER (WHERE column_name='relative_strength') AS rs FROM information_schema.columns WHERE table_name='stock_technical'`);
await check("FR/IT/CH/SE non-stock deactivated (active count should be near 0 for the known patterns)", `
  SELECT count(*) AS still_active FROM stocks
  WHERE is_active = true AND (
    (country = 'FR' AND yahoo_symbol LIKE '%.NX')
    OR (country = 'IT' AND yahoo_symbol LIKE '%.TI')
    OR (country = 'CH' AND (ticker ~ '^P[ZB][0-9]+$' OR ticker ~ '-USD$' OR ticker ~ '^HIL[0-9]+$'))
    OR (country = 'SE' AND (ticker ~ '^(BEAR|BULL|MINI-[LS])-' OR ticker ~ '-(BTA|TR|UR)$' OR ticker ~ '^WEI[CS]' OR ticker ~ 'SHBX$' OR ticker ~ 'NDSX$'))
  )`);
await check("holdings.country backfill (sanity re-check)", `SELECT count(*) FILTER (WHERE country IS NOT NULL) AS with_country, count(*) AS total FROM holdings WHERE asset_type='FUND'`);
await check("174 preferred-share dedup (sanity re-check)", `SELECT count(*) AS active_dollar FROM stocks WHERE yahoo_symbol LIKE '%$%' AND is_active = true`);

await c.end();
