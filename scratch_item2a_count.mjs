import pg from "pg";
const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
await c.connect();

// Funds with a code, no holdings of their own, but a sibling (same base code, trailing letter
// stripped) DOES have holdings -- this is the existing fallback already working in production.
const r1 = await c.query(`
  WITH base AS (
    SELECT id, code, regexp_replace(code, '[A-Za-z]+$', '') AS base_code
    FROM funds WHERE code IS NOT NULL AND is_active = true
  )
  SELECT count(*)::int AS n FROM base b
  WHERE NOT EXISTS (SELECT 1 FROM holdings h WHERE h.fund_id = b.id)
    AND EXISTS (
      SELECT 1 FROM base b2 JOIN holdings h2 ON h2.fund_id = b2.id
      WHERE b2.base_code = b.base_code AND b2.id <> b.id
    )
`);
console.log("already-working via existing code-based fallback (has code, no own holdings, sibling has holdings):", r1.rows[0].n);

// Codeless funds (the item-4 population) whose duplicate "coded sibling" (matched by the same
// name-based family grouping as item 4) DOES have holdings -- this is the gap item 2(a) is asking
// about, blocked on the item-4 duplicate-row decision.
function familyBaseName(name) {
  const noDisclosure = name.replace(/\([^)]*\)\s*$/, "");
  const idx = noDisclosure.lastIndexOf("-");
  return (idx > 0 ? noDisclosure.slice(0, idx) : noDisclosure).trim();
}
const codeless = await c.query(`SELECT id, name FROM funds WHERE is_active = true AND code IS NULL AND currency = 'TWD'`);
const coded = await c.query(`SELECT id, name, code FROM funds WHERE is_active = true AND code IS NOT NULL`);
const byBase = new Map();
for (const f of coded.rows) {
  const b = familyBaseName(f.name);
  if (!byBase.has(b)) byBase.set(b, []);
  byBase.get(b).push(f.id);
}
let blockedByItem4 = 0, codedSiblingHasHoldings = 0;
for (const f of codeless.rows) {
  const siblings = byBase.get(familyBaseName(f.name));
  if (!siblings || siblings.length === 0) continue;
  blockedByItem4++;
  const hh = await c.query(`SELECT count(*)::int AS n FROM holdings WHERE fund_id = ANY($1::text[])`, [siblings]);
  if (hh.rows[0].n > 0) codedSiblingHasHoldings++;
}
console.log("codeless funds that are duplicates of a coded fund (item-4 population):", blockedByItem4);
console.log("...of which the coded sibling already has holdings (would show via existing fallback once item-4 resolved):", codedSiblingHasHoldings);

await c.end();
