import pg from "pg";
const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
await c.connect();

const rows = await c.query(`SELECT holding_name FROM holdings WHERE source LIKE 'MONEYDJ%' AND holding_name ~ '[0-9](\\.[0-9]+)?%'`);
console.log("total coupon-bearing (bond-like) MoneyDJ holdings rows:", rows.rows.length);

let fullDateParseable = 0, yearOnly = 0, truncatedUnparseable = 0, other = 0;
const truncExamples = [];
for (const { holding_name: name } of rows.rows) {
  if (/\d{1,2}\/\d{1,2}\/\d{4}\b/.test(name)) { fullDateParseable++; continue; } // MM/DD/YYYY, unambiguous
  if (/\d{1,2}(JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)\d{4}\b/i.test(name)) { fullDateParseable++; continue; } // DDMMMYYYY, unambiguous
  if (/\d{1,2}\.\d{2}\.\d{4}\b/.test(name)) { fullDateParseable++; continue; } // DD.MM.YYYY, unambiguous
  if (/%[^0-9]*\d{4}\s*$/.test(name)) { yearOnly++; continue; } // year-only, maturity year known but not exact date
  // Ends mid-way through a partial date token (1-2 trailing digits, or a 2-3 letter month abbrev with no year) -- the
  // year was truncated away and cannot be recovered from the string.
  if (/%\s*\d{1,2}$/.test(name) || /(JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)\s*$/i.test(name) || /\d{1,2}(JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)\d{0,3}$/i.test(name)) {
    truncatedUnparseable++;
    if (truncExamples.length < 8) truncExamples.push(name);
    continue;
  }
  other++;
}
console.log({ fullDateParseable, yearOnly, truncatedUnparseable, other });
console.log("truncated examples:", truncExamples);
await c.end();
