import pg from "pg";
const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
await c.connect();

const r = await c.query(`
  SELECT count(*)::int AS total,
    count(*) FILTER (WHERE country='FR')::int AS fr,
    count(*) FILTER (WHERE country='IT')::int AS it,
    count(*) FILTER (WHERE country='CH')::int AS ch,
    count(*) FILTER (WHERE country='SE')::int AS se
  FROM stocks
  WHERE is_active = true AND (
    (country = 'FR' AND yahoo_symbol LIKE '%.NX')
    OR (country = 'IT' AND yahoo_symbol LIKE '%.TI')
    OR (country = 'CH' AND (ticker ~ '^P[ZB][0-9]+$' OR ticker ~ '-USD$' OR ticker ~ '^HIL[0-9]+$'))
    OR (country = 'SE' AND (ticker ~ '^(BEAR|BULL|MINI-[LS])-' OR ticker ~ '-(BTA|TR|UR)$' OR ticker ~ '^WEI[CS]' OR ticker ~ 'SHBX$' OR ticker ~ 'NDSX$'))
  )
`);
console.log("candidate counts:", r.rows[0]);

const r2 = await c.query(`
  SELECT count(*)::int AS n
  FROM stocks
  WHERE is_active = true AND (
    (country = 'FR' AND yahoo_symbol LIKE '%.NX')
    OR (country = 'IT' AND yahoo_symbol LIKE '%.TI')
    OR (country = 'CH' AND (ticker ~ '^P[ZB][0-9]+$' OR ticker ~ '-USD$' OR ticker ~ '^HIL[0-9]+$'))
    OR (country = 'SE' AND (ticker ~ '^(BEAR|BULL|MINI-[LS])-' OR ticker ~ '-(BTA|TR|UR)$' OR ticker ~ '^WEI[CS]' OR ticker ~ 'SHBX$' OR ticker ~ 'NDSX$'))
  )
  AND latest_date >= current_date - interval '7 days' AND latest_close IS NOT NULL
`);
console.log("abort-condition B (recently-priced among candidates):", r2.rows[0].n);

await c.end();
