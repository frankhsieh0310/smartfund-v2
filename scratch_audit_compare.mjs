import pg from "pg";
const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
await c.connect();

console.log("=== B1: stock price coverage by market (>7 days stale or NULL) ===");
const b1 = await c.query(`
  SELECT country,
    count(*)::int AS total,
    count(*) FILTER (WHERE latest_date >= current_date - interval '7 days')::int AS fresh,
    round(100.0 * count(*) FILTER (WHERE latest_date >= current_date - interval '7 days') / count(*), 1) AS pct,
    max(latest_date) AS max_date
  FROM stocks WHERE is_active = true
  GROUP BY country ORDER BY pct ASC
`);
console.log(JSON.stringify(b1.rows, null, 2));

console.log("=== B3: fundamentals coverage by market ===");
const b3 = await c.query(`
  SELECT s.country,
    count(*)::int AS total,
    count(*) FILTER (WHERE EXISTS (SELECT 1 FROM stock_financial_facts f WHERE f.stock_id = s.id AND f.metric = 'yahoo_fundamentals.pe'))::int AS with_pe
  FROM stocks s WHERE s.is_active = true
  GROUP BY s.country ORDER BY with_pe DESC
`);
console.log(JSON.stringify(b3.rows, null, 2));

console.log("=== B4: fund NAV staleness ===");
const b4 = await c.query(`
  SELECT count(*)::int AS total,
    count(*) FILTER (WHERE latest_nav_date < current_date - interval '30 days' OR latest_nav_date IS NULL)::int AS stale_30d
  FROM funds WHERE is_active = true
`);
console.log(JSON.stringify(b4.rows, null, 2));

console.log("=== B5: holdings coverage ===");
const b5fund = await c.query(`SELECT count(*)::int AS total_active_funds, count(*) FILTER (WHERE EXISTS (SELECT 1 FROM holdings h WHERE h.fund_id = f.id))::int AS with_holdings FROM funds f WHERE f.is_active = true`);
console.log("funds:", JSON.stringify(b5fund.rows, null, 2));
const b5country = await c.query(`SELECT count(*)::int AS total, count(*) FILTER (WHERE country IS NOT NULL)::int AS with_country FROM holdings WHERE asset_type = 'FUND'`);
console.log("holdings.country (FUND):", JSON.stringify(b5country.rows, null, 2));

console.log("=== B8: 13F ===");
const b8 = await c.query(`SELECT status, attempted, completed, failed, started_at FROM production_scheduler_runs WHERE job_id = 'CLOUD_SEC_13F_SYNC' ORDER BY started_at DESC LIMIT 1`);
console.log(JSON.stringify(b8.rows, null, 2));
const b8max = await c.query(`SELECT max(filed_at) AS max_date FROM institutional_holdings`);
console.log(JSON.stringify(b8max.rows, null, 2));

console.log("=== B7: bond yields ===");
const b7 = await c.query(`SELECT max(obs_date) AS max_date FROM yield_curve_points`);
console.log("yield_curve_points max date:", JSON.stringify(b7.rows, null, 2));

console.log("=== B9: prospectus fee ===");
const b9 = await c.query(`SELECT count(*)::int AS total, count(*) FILTER (WHERE mgmt_fee_rate_prospectus_text IS NOT NULL)::int AS with_fee_text FROM funds WHERE is_active = true`);
console.log(JSON.stringify(b9.rows, null, 2));

console.log("=== bond coupon/maturity (this round's work) ===");
const bond = await c.query(`SELECT count(*)::int AS total_bond_like, count(*) FILTER (WHERE coupon_rate IS NOT NULL)::int AS with_coupon, count(*) FILTER (WHERE maturity_date IS NOT NULL)::int AS with_maturity FROM holdings WHERE source LIKE 'MONEYDJ%' AND holding_name ~ '[0-9](\\.[0-9]+)?%'`);
console.log(JSON.stringify(bond.rows, null, 2));

await c.end();
