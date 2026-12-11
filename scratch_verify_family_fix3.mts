import { CATHAY_FUND_MAPPINGS, YUANTA_FUND_MAPPINGS } from "./lib/cloud-ingestion/issuerFundMappings";
import { prisma } from "./lib/prisma";
// re-import internal helper indirectly isn't exported; re-declare identical copy here for the test,
// but verify SQL/JS agreement explicitly first.

function familyBaseNameJS(name: string): string {
  const noDisclosure = name.replace(/\([^)]*\)\s*$/, "");
  const idx = noDisclosure.lastIndexOf("-");
  return (idx > 0 ? noDisclosure.slice(0, idx) : noDisclosure).trim();
}

async function buildFamilySiblingMap(mappings: { fundIds: string[] }[]) {
  const allFundIds = [...new Set(mappings.flatMap((m) => m.fundIds))];
  const result = new Map<string, string[]>();
  if (allFundIds.length === 0) return result;
  const ownRows = await prisma.$queryRawUnsafe<{ id: string; name: string }[]>(
    `SELECT id, name FROM funds WHERE id = ANY($1::text[])`, allFundIds,
  );
  const knownBases = [...new Set(ownRows.map((r) => familyBaseNameJS(r.name)))];
  if (knownBases.length === 0) return result;
  const familyFunds = await prisma.$queryRawUnsafe<{ id: string; name: string }[]>(
    `SELECT id, name FROM funds
     WHERE regexp_replace(regexp_replace(name, '\\([^)]*\\)\\s*$', ''), '-[^-]*$', '') = ANY($1::text[])`,
    knownBases,
  );
  const byBase = new Map<string, string[]>();
  for (const f of familyFunds) {
    const base = familyBaseNameJS(f.name);
    if (!byBase.has(base)) byBase.set(base, []);
    byBase.get(base)!.push(f.id);
  }
  for (const f of familyFunds) result.set(f.id, byBase.get(familyBaseNameJS(f.name))!);
  return result;
}

async function testIssuer(name: string, mappings: { sourceId: string; fundIds: string[] }[], source: string) {
  const siblingMap = await buildFamilySiblingMap(mappings);
  const nameById = new Map<string, string>();
  const allIds = [...new Set(mappings.flatMap((m) => m.fundIds))];
  const rows = await prisma.$queryRawUnsafe<{ id: string; name: string }[]>(`SELECT id, name FROM funds WHERE id = ANY($1::text[])`, allIds);
  for (const r of rows) nameById.set(r.id, r.name);

  let oldFlag = 0, newFlag = 0, total = 0;
  const stillFlagged: string[] = [];
  for (const m of mappings) {
    const own = await prisma.$queryRawUnsafe<{ fund_id: string; holding_name: string; as_of_date: string }[]>(
      `SELECT fund_id, holding_name, as_of_date::text FROM holdings WHERE fund_id = ANY($1::text[]) AND source = $2 ORDER BY as_of_date DESC LIMIT 10`,
      m.fundIds, source,
    );
    if (own.length === 0) continue;
    total++;
    const asOfDate = own[0].as_of_date;
    const ownNames = new Set(own.filter((r) => r.as_of_date === asOfDate).map((r) => r.holding_name));
    const excludeOld = m.fundIds;
    const excludeNew = [...new Set([...m.fundIds, ...m.fundIds.flatMap((id) => siblingMap.get(id) ?? [])])];
    for (const [tag, exclude, inc] of [["old", excludeOld, () => oldFlag++], ["new", excludeNew, () => newFlag++]] as const) {
      const other = await prisma.$queryRawUnsafe<{ fund_id: string; holding_name: string }[]>(
        `SELECT fund_id, holding_name FROM holdings WHERE source=$1 AND as_of_date=$2::date AND asset_type='FUND' AND fund_id <> ALL($3::text[])`,
        source, asOfDate, exclude,
      );
      const byFund = new Map<string, Set<string>>();
      for (const r of other) { if (!byFund.has(r.fund_id)) byFund.set(r.fund_id, new Set()); byFund.get(r.fund_id)!.add(r.holding_name); }
      let flagged = false;
      for (const [fid, names] of byFund) {
        if (names.size === ownNames.size && [...names].every((n) => ownNames.has(n))) {
          flagged = true;
          if (tag === "new") stillFlagged.push(`${m.sourceId} ${nameById.get(m.fundIds[0])}  vs  ${fid} ${nameById.get(fid)}`);
        }
      }
      if (flagged) inc();
    }
  }
  console.log(`=== ${name} === tested=${total} old=${oldFlag} new=${newFlag}`);
  for (const s of stillFlagged) console.log("  still:", s);
}

async function main() {
  await testIssuer("Cathay", CATHAY_FUND_MAPPINGS, "CATHAY_OFFICIAL_MONTHLY");
  await testIssuer("Yuanta", YUANTA_FUND_MAPPINGS, "YUANTA_OFFICIAL_MONTHLY");
  await prisma.$disconnect();
}
main().catch((e) => { console.error(e); process.exit(1); });
