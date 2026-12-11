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
console.log("header sample:", header.slice(0, 8));

const sampleNames = [
  "中國信託 ESG 碳商機多重資產基金-臺幣A",
  "中國信託 ESG 碳商機多重資產基金-臺幣B",
  "中國信託 ESG 碳商機多重資產基金-臺幣NB",
];
for (const line of lines.slice(1)) {
  const fields = line.split(",");
  const name = fields[nameIdx];
  if (sampleNames.some((s) => nfkcNameKey(s) === nfkcNameKey(name))) {
    console.log("SITCA ROW:", name, "| taxId:", fields[taxIdx]);
  }
}

// What does our DB currently have as the master fund's code for this family?
const r = await c.query(`SELECT id, name, code FROM funds WHERE name LIKE '%中國信託 ESG 碳商機多重資產基金%' OR name LIKE '%中國信託ESG碳商機多重資產基金%'`);
console.log("DB rows:", JSON.stringify(r.rows, null, 2));

await c.end();
