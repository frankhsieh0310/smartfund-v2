import pg from "pg";
const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
await c.connect();

const total = await c.query(`SELECT count(*)::int AS n FROM holdings WHERE source LIKE 'MONEYDJ%'`);
console.log("total MoneyDJ holdings rows:", total.rows[0].n);

const bondLike = await c.query(`SELECT count(*)::int AS n FROM holdings WHERE source LIKE 'MONEYDJ%' AND holding_name ~ '[0-9]{1,2}(\\.[0-9]{1,3})?%'`);
console.log("bond-like (has a % coupon pattern):", bondLike.rows[0].n);

const rows = await c.query(`SELECT holding_name FROM holdings WHERE source LIKE 'MONEYDJ%' AND holding_name ~ '[0-9]{1,2}(\\.[0-9]{1,3})?%'`);

const patterns = {
  "MM/DD/YYYY (4-digit year, 2 slash parts)": /\d{1,2}\/\d{1,2}\/\d{4}\b/,
  "M/YY or MM/YY (2-digit year after coupon, single slash)": /%\s*\d{1,2}\/\d{2}\b(?!\d)/,
  "M/DD/YY (2-digit year, 2 slash parts)": /\d{1,2}\/\d{1,2}\/\d{2}\b(?!\d)/,
  "year only, no slash (e.g. '2052')": /%\s*\d{4}\b/,
  "no date at all after coupon": /%\s*$/,
};

const counts = {};
const examples = {};
for (const name of rows.rows.map((r) => r.holding_name)) {
  let matched = null;
  if (/\d{1,2}\/\d{1,2}\/\d{4}\b/.test(name)) matched = "MM/DD/YYYY (4-digit year, 2 slash parts)";
  else if (/\d{1,2}(JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)\d{4}\b/i.test(name)) matched = "DDMMMYYYY no separators (e.g. '09FEB2041')";
  else if (/\d{1,2}\/\d{1,2}\/\d{2}\b(?!\d)/.test(name)) matched = "M/DD/YY (2-digit year, 2 slash parts)";
  else if (/%\s*\d{1,2}\/\d{2}\b(?!\d)/.test(name)) matched = "M/YY or MM/YY (2-digit year after coupon, single slash)";
  else if (/%[^0-9]*\d{4}\b/.test(name)) matched = "year only, no slash (e.g. '2052')";
  else matched = "OTHER / no recognizable date";
  counts[matched] = (counts[matched] ?? 0) + 1;
  if (!examples[matched]) examples[matched] = [];
  if (examples[matched].length < 4) examples[matched].push(name);
}
console.log(JSON.stringify(counts, null, 2));
console.log(JSON.stringify(examples, null, 2));
await c.end();
