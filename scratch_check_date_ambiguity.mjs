import pg from "pg";
const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
await c.connect();

const rows = await c.query(`SELECT holding_name FROM holdings WHERE source LIKE 'MONEYDJ%' AND holding_name ~ '[0-9](\\.[0-9]+)?%' AND holding_name ~ '[0-9]{1,2}/[0-9]{1,2}/[0-9]{4}'`);
let unambiguous = 0, ambiguous = 0;
const ambiguousExamples = [];
for (const { holding_name: name } of rows.rows) {
  const m = name.match(/(\d{1,2})\/(\d{1,2})\/\d{4}\b/);
  if (!m) { console.log("NO JS MATCH:", name); continue; }
  const a = Number(m[1]), b = Number(m[2]);
  if (a > 12 || b > 12) unambiguous++;
  else { ambiguous++; if (ambiguousExamples.length < 5) ambiguousExamples.push(name); }
}
console.log("MM/DD/YYYY-style rows total:", rows.rows.length);
console.log("unambiguous (one part >12):", unambiguous);
console.log("ambiguous (both parts <=12):", ambiguous);
console.log(ambiguousExamples);
await c.end();
