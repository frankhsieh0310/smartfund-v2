import pg from "pg";
import fs from "node:fs";
const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
await c.connect();

function familyBaseName(name) {
  const noDisclosure = name.replace(/\([^)]*\)\s*$/, "");
  const idx = noDisclosure.lastIndexOf("-");
  return (idx > 0 ? noDisclosure.slice(0, idx) : noDisclosure).trim();
}

const codeless = await c.query(`SELECT id, name FROM funds WHERE is_active = true AND code IS NULL AND currency = 'TWD'`);
const coded = await c.query(`SELECT id, name, code FROM funds WHERE is_active = true AND code IS NOT NULL`);

const consistent = [];
const inconsistent = [];
const noCodedSibling = [];
const ambiguousSibling = [];

for (const dup of codeless.rows) {
  // 精確比對：coded基金的名稱要「以codeless基金的名稱為開頭」（也就是codeless那筆是coded那筆
  // 去掉結尾法規揭露文字後的版本），比上一版用family base name分組精準很多——base name分組
  // 太粗，會把同一基金家族裡不同幣別/級別的coded基金全部混在一起變成假性歧義。
  const siblings = coded.rows.filter((f) => f.name.startsWith(dup.name) && f.name.length > dup.name.length);
  if (siblings.length === 0) { noCodedSibling.push(dup); continue; }
  if (siblings.length > 1) { ambiguousSibling.push({ dup, siblings }); continue; }
  const master = siblings[0];

  const dupHist = await c.query(`SELECT date::text, nav::text FROM fund_history WHERE fund_id = $1`, [dup.id]);
  const masterHist = await c.query(`SELECT date::text, nav::text FROM fund_history WHERE fund_id = $1`, [master.id]);
  const masterByDate = new Map(masterHist.rows.map((r) => [r.date, r.nav]));
  const dupByDate = new Map(dupHist.rows.map((r) => [r.date, r.nav]));

  let hasOverlap = false, allMatch = true;
  const mismatches = [];
  for (const [date, nav] of dupByDate) {
    const masterNav = masterByDate.get(date);
    if (masterNav === undefined) continue;
    hasOverlap = true;
    const diff = Math.abs(Number(nav) - Number(masterNav));
    const tol = Math.max(0.01, Number(masterNav) * 0.001); // 1/1000 relative or 0.01 absolute, whichever larger
    if (diff > tol) { allMatch = false; mismatches.push({ date, dupNav: nav, masterNav }); }
  }

  const datesToBackfill = [...dupByDate.keys()].filter((d) => !masterByDate.has(d));

  if (!hasOverlap) {
    // no overlapping dates at all -- still treat consistency as "unknown", be conservative and
    // put in inconsistent-for-review bucket since we can't verify agreement
    inconsistent.push({ dupId: dup.id, dupName: dup.name, masterId: master.id, masterName: master.name, reason: "NO_OVERLAPPING_DATES", datesToBackfill: datesToBackfill.length });
    continue;
  }
  if (!allMatch) {
    inconsistent.push({ dupId: dup.id, dupName: dup.name, masterId: master.id, masterName: master.name, reason: "NAV_MISMATCH", mismatches: mismatches.slice(0, 3) });
    continue;
  }
  consistent.push({ dupId: dup.id, dupName: dup.name, masterId: master.id, masterName: master.name, datesToBackfill, dupRowCount: dupHist.rows.length });
}

console.log("consistent (safe to merge+deactivate):", consistent.length);
console.log("inconsistent (needs manual review, not touched):", inconsistent.length);
console.log("no coded sibling found:", noCodedSibling.length);
console.log("ambiguous (>1 coded sibling matched same base name):", ambiguousSibling.length);

fs.writeFileSync("scratch_dup_fund_consistent.json", JSON.stringify(consistent, null, 2));
fs.writeFileSync("scratch_dup_fund_inconsistent.json", JSON.stringify(inconsistent, null, 2));
fs.writeFileSync("scratch_dup_fund_nocoded.json", JSON.stringify(noCodedSibling.map((f) => ({ id: f.id, name: f.name })), null, 2));
fs.writeFileSync("scratch_dup_fund_ambiguous.json", JSON.stringify(ambiguousSibling.map((a) => ({ dup: a.dup.name, siblings: a.siblings.map((s) => s.name) })), null, 2));

const totalBackfillDates = consistent.reduce((sum, c) => sum + c.datesToBackfill.length, 0);
console.log("total NAV dates to backfill across all consistent pairs:", totalBackfillDates);

await c.end();
