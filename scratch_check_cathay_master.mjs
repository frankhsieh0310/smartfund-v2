import pg from "pg";
const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
await c.connect();
const ids = [
  "1dafce6f-c52d-4ff0-9e05-9bf33a0381d8", // F01 新台幣A
  "73b23fd5-49da-4746-8cd6-3c2e99ec6f24", // FEK 新台幣B
  "a7e029c6-88fd-42d3-95c6-9e11a8fbcf31", // FEL 新台幣NB
  "f9f66366-01d5-41ff-9772-8a208df61b6d", // FAM 新台幣I
];
const r = await c.query(
  `SELECT f.id, f.name, fsc.master_fund_id FROM funds f LEFT JOIN fund_share_classes fsc ON fsc.fund_id = f.id WHERE f.id = ANY($1)`,
  [ids],
);
console.log(JSON.stringify(r.rows, null, 2));

// how many fund_share_classes rows total, and coverage
const total = await c.query(`SELECT count(*)::int AS n FROM fund_share_classes WHERE master_fund_id IS NOT NULL`);
console.log("fund_share_classes with master_fund_id set:", total.rows[0].n);
await c.end();
