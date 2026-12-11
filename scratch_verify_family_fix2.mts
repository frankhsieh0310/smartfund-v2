import { CATHAY_FUND_MAPPINGS } from "./lib/cloud-ingestion/issuerFundMappings";
import { prisma } from "./lib/prisma";

function familyBaseName(name: string): string {
  const noDisclosure = name.replace(/\([^)]*\)\s*$/, "");
  const idx = noDisclosure.lastIndexOf("-");
  return (idx > 0 ? noDisclosure.slice(0, idx) : noDisclosure).trim();
}

async function main() {
  const allFundIds = [...new Set(CATHAY_FUND_MAPPINGS.flatMap((m) => m.fundIds))];
  const repRows = await prisma.$queryRawUnsafe<{ id: string; company: string | null }[]>(
    `SELECT id, company FROM funds WHERE id = ANY($1::text[])`, allFundIds,
  );
  const companies = [...new Set(repRows.map((r) => r.company).filter((c): c is string => !!c))];
  const companyFunds = await prisma.$queryRawUnsafe<{ id: string; name: string }[]>(
    `SELECT id, name FROM funds WHERE company = ANY($1::text[])`, companies,
  );
  const byBase = new Map<string, string[]>();
  for (const f of companyFunds) {
    const base = familyBaseName(f.name);
    if (!byBase.has(base)) byBase.set(base, []);
    byBase.get(base)!.push(f.id);
  }
  const siblingMap = new Map<string, string[]>();
  for (const f of companyFunds) siblingMap.set(f.id, byBase.get(familyBaseName(f.name))!);
  const nameById = new Map(companyFunds.map((f) => [f.id, f.name] as const));

  for (const m of CATHAY_FUND_MAPPINGS) {
    const own = await prisma.$queryRawUnsafe<{ fund_id: string; holding_name: string; weight: string; as_of_date: string }[]>(
      `SELECT fund_id, holding_name, weight::text, as_of_date::text FROM holdings
       WHERE fund_id = ANY($1::text[]) AND source = 'CATHAY_OFFICIAL_MONTHLY' ORDER BY as_of_date DESC LIMIT 10`,
      m.fundIds,
    );
    if (own.length === 0) continue;
    const asOfDate = own[0].as_of_date;
    const ownNames = new Set(own.filter((r) => r.as_of_date === asOfDate).map((r) => r.holding_name));
    const excludeNew = [...new Set([...m.fundIds, ...m.fundIds.flatMap((id) => siblingMap.get(id) ?? [])])];
    const otherNew = await prisma.$queryRawUnsafe<{ fund_id: string; holding_name: string }[]>(
      `SELECT fund_id, holding_name FROM holdings WHERE source='CATHAY_OFFICIAL_MONTHLY' AND as_of_date=$1::date AND asset_type='FUND' AND fund_id <> ALL($2::text[])`,
      asOfDate, excludeNew,
    );
    const byFund = new Map<string, Set<string>>();
    for (const r of otherNew) {
      if (!byFund.has(r.fund_id)) byFund.set(r.fund_id, new Set());
      byFund.get(r.fund_id)!.add(r.holding_name);
    }
    for (const [fid, names] of byFund) {
      if (names.size === ownNames.size && [...names].every((n) => ownNames.has(n))) {
        console.log("STILL FLAGGED:", m.sourceId, nameById.get(m.fundIds[0]), "  vs  ", fid, nameById.get(fid));
      }
    }
  }
  await prisma.$disconnect();
}
main().catch((e) => { console.error(e); process.exit(1); });
