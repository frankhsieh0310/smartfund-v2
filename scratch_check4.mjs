import pg from "pg";
const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
await c.connect();

function nfkcNameKey(name) {
  return String(name ?? "").normalize("NFKC").replace(/\s+/g, "").replace(/臺/g, "台").toLowerCase();
}

const res = await fetch("https://www.sitca.org.tw/MemberK0000/F/03/nav.csv", { headers: { "User-Agent": "Mozilla/5.0" } });
const buf = Buffer.from(await res.arrayBuffer());
const csv = buf.toString("utf8");
const lines = csv.split(/\r?\n/).filter(Boolean);
const header = lines[0].split(",");
const taxIdx = header.indexOf("基金統編");
const nameIdx = header.indexOf("基金名稱");
const sitcaByName = new Map();
for (const line of lines.slice(1)) {
  const fields = line.split(",");
  const name = fields[nameIdx];
  const taxId = fields[taxIdx];
  if (!name || !taxId) continue;
  const key = nfkcNameKey(name);
  if (!sitcaByName.has(key)) sitcaByName.set(key, []);
  sitcaByName.get(key).push(taxId);
}

const codeless = await c.query(`SELECT id, name FROM funds WHERE is_active = true AND code IS NULL AND currency = 'TWD'`);

let matched = [];
for (const fund of codeless.rows) {
  const key = nfkcNameKey(fund.name);
  const hits = sitcaByName.get(key);
  if (!hits) continue;
  const uniq = [...new Set(hits)];
  if (uniq.length === 1) matched.push({ id: fund.id, name: fund.name, taxId: uniq[0] });
}

// For each matched taxId that collides with an existing fund.code, inspect:
// is the existing-code fund's name the SAME as the codeless fund's name + extra disclosure text appended?
// and does the codeless (short-name, null-code) fund have zero price history rows (dead duplicate)?
let dupLikeCount = 0, otherCollision = 0, hasDataCount = 0;
const examples = [];
for (const m of matched) {
  const existing = await c.query(`SELECT id, name FROM funds WHERE code = $1 LIMIT 1`, [m.taxId]);
  if (existing.rows.length === 0) continue; // genuinely safe/new - shouldn't happen per earlier result but double check
  const ex = existing.rows[0];
  const isPrefixDup = ex.name.startsWith(m.name) && ex.name.length > m.name.length;
  if (isPrefixDup) dupLikeCount++; else otherCollision++;

  const hist = await c.query(`SELECT count(*)::int AS n FROM fund_history WHERE fund_id = $1`, [m.id]);
  const n = hist.rows[0].n;
  if (n > 0) hasDataCount++;
  if (examples.length < 5) examples.push({ codelessName: m.name, codelessId: m.id, existingName: ex.name, existingId: ex.id, taxId: m.taxId, isPrefixDup, codelessHistoryRows: n });
}
console.log("matched total:", matched.length);
console.log("dup-like (existing name = codeless name + extra suffix):", dupLikeCount);
console.log("other collision type:", otherCollision);
console.log("codeless side has >0 fund_history rows:", hasDataCount);
console.log(JSON.stringify(examples, null, 2));

await c.end();
