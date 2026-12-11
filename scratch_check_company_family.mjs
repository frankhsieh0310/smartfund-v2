import pg from "pg";
const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
await c.connect();

function familyBaseName(name) {
  const noDisclosure = name.replace(/\([^)]*\)\s*$/, "");
  const idx = noDisclosure.lastIndexOf("-");
  return (idx > 0 ? noDisclosure.slice(0, idx) : noDisclosure).trim();
}

const r = await c.query(`SELECT id, name, company FROM funds WHERE id = $1`, ["1dafce6f-c52d-4ff0-9e05-9bf33a0381d8"]);
console.log(r.rows);

const company = r.rows[0]?.company;
console.log("company:", company);

const siblings = await c.query(`SELECT id, name FROM funds WHERE company = $1`, [company]);
console.log("total funds under this company:", siblings.rows.length);

const groups = new Map();
for (const f of siblings.rows) {
  const b = familyBaseName(f.name);
  if (!groups.has(b)) groups.set(b, []);
  groups.get(b).push(f.name);
}
let multiCount = 0;
for (const [b, names] of groups) {
  if (names.length > 1) {
    multiCount++;
    if (multiCount <= 5) console.log(b, "=>", names);
  }
}
console.log("total base-name groups:", groups.size, "groups with >1 member (siblings):", multiCount);
await c.end();
