import { prisma } from "./lib/prisma";
import { nfkcNameKey } from "./lib/sitca-nav-sync/matching";
import { writeFileSync } from "node:fs";

async function main() {
  const res = await fetch("https://www.sitca.org.tw/MemberK0000/F/03/nav.csv", { headers: { "User-Agent": "Mozilla/5.0" } });
  const buf = Buffer.from(await res.arrayBuffer());
  let csv = buf.toString("utf8");
  if (!/基金代號|基金名稱/.test(csv)) csv = new TextDecoder("big5" as any).decode(buf);
  const lines = csv.split(/\r?\n/).filter(Boolean);
  const header = lines[0].split(",");
  const taxIdx = header.indexOf("基金統編");
  const nameIdx = header.indexOf("基金名稱");
  const sitcaByName = new Map<string, string[]>();
  for (const line of lines.slice(1)) {
    const fields = line.split(",");
    const name = fields[nameIdx];
    const taxId = fields[taxIdx];
    if (!name || !taxId) continue;
    const key = nfkcNameKey(name);
    if (!sitcaByName.has(key)) sitcaByName.set(key, []);
    sitcaByName.get(key)!.push(taxId);
  }

  // Codeless funds overall (not just stale TWD -- the broader set), currency TWD only since SITCA
  // covers domestic funds.
  const codeless = await prisma.$queryRawUnsafe<Array<{ id: string; name: string; code: string | null }>>(
    `SELECT id, name, code FROM funds WHERE is_active = true AND code IS NULL AND currency = 'TWD'`,
  );

  const pairs: Array<{ id: string; name: string; taxId: string }> = [];
  let ambiguous = 0, noMatch = 0;
  for (const fund of codeless) {
    const key = nfkcNameKey(fund.name);
    const hits = sitcaByName.get(key);
    if (!hits) { noMatch++; continue; }
    const uniqueHits = [...new Set(hits)];
    if (uniqueHits.length === 1) pairs.push({ id: fund.id, name: fund.name, taxId: uniqueHits[0] });
    else ambiguous++;
  }
  console.log("total codeless TWD funds:", codeless.length, "matched:", pairs.length, "ambiguous:", ambiguous, "no match:", noMatch);

  // Also check: does the matched taxId already belong to ANOTHER fund's code (collision guard)?
  const existingCodes = await prisma.$queryRawUnsafe<Array<{ code: string }>>(`SELECT code FROM funds WHERE code IS NOT NULL`);
  const existingCodeSet = new Set(existingCodes.map((r) => r.code));
  const safePairs = pairs.filter((p) => !existingCodeSet.has(p.taxId));
  const collided = pairs.length - safePairs.length;
  console.log("safe to apply (no collision with existing codes):", safePairs.length, "collided (skip):", collided);

  const values = safePairs.map((p) => `  ('${p.id}', '${p.taxId.replace(/'/g, "''")}')`).join(",\n");
  writeFileSync("scratch_sitca_backfill_values.txt", `total=${safePairs.length}\n${values}\n`);
  await prisma.$disconnect();
}
main().catch((e) => { console.error(e); process.exit(1); });
