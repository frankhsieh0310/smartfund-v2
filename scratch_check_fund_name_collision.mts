import { prisma } from "./lib/prisma";

async function main() {
  const rows = await prisma.$queryRawUnsafe<any[]>(`
    SELECT f.id, f.name, f.code, fsc.master_fund_id, fsc.share_class_label
    FROM funds f
    LEFT JOIN fund_share_classes fsc ON fsc.fund_id = f.id
    WHERE f.is_active = true AND f.code IS NULL AND f.currency = 'TWD'
    ORDER BY f.name LIMIT 20
  `);
  console.log(JSON.stringify(rows, null, 2));

  // check: do codeless funds share identical `name` text with an already-coded fund?
  const dup = await prisma.$queryRawUnsafe<any[]>(`
    SELECT a.name, a.id AS codeless_id, b.id AS coded_id, b.code
    FROM funds a
    JOIN funds b ON b.name = a.name AND b.code IS NOT NULL AND b.id != a.id
    WHERE a.is_active = true AND a.code IS NULL AND a.currency = 'TWD'
    LIMIT 20
  `);
  console.log("exact name collisions with coded funds:", dup.length);
  console.log(JSON.stringify(dup, null, 2));

  const colCount = await prisma.$queryRawUnsafe<any[]>(`
    SELECT count(*)::int AS n
    FROM funds a
    JOIN funds b ON b.name = a.name AND b.code IS NOT NULL AND b.id != a.id
    WHERE a.is_active = true AND a.code IS NULL AND a.currency = 'TWD'
  `);
  console.log("total exact-name-collision count:", colCount[0].n);

  await prisma.$disconnect();
}
main().catch((e) => { console.error(e); process.exit(1); });
