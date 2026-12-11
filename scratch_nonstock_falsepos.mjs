import pg from "pg";
const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
await c.connect();

const r = await c.query(`
  SELECT country, ticker, yahoo_symbol, latest_date, latest_close
  FROM stocks
  WHERE is_active = true AND (
    (country = 'FR' AND yahoo_symbol LIKE '%.NX')
    OR (country = 'IT' AND yahoo_symbol LIKE '%.TI')
    OR (country = 'CH' AND (ticker ~ '^P[ZB][0-9]+$' OR ticker ~ '-USD$' OR ticker ~ '^HIL[0-9]+$'))
    OR (country = 'SE' AND (ticker ~ '^(BEAR|BULL|MINI-[LS])-' OR ticker ~ '-(BTA|TR|UR)$' OR ticker ~ '^WEI[CS]' OR ticker ~ 'SHBX$' OR ticker ~ 'NDSX$'))
  )
  AND latest_date >= current_date - interval '7 days' AND latest_close IS NOT NULL
  ORDER BY country, ticker
`);
const byCountry = {};
for (const row of r.rows) {
  byCountry[row.country] = byCountry[row.country] || [];
  byCountry[row.country].push(row.ticker);
}
for (const [k, v] of Object.entries(byCountry)) {
  console.log(k, v.length, v.slice(0, 40).join(", "));
}
await c.end();
