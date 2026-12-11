import { readFileSync } from "node:fs";

const sharedXml = readFileSync("C:/Users/User/AppData/Local/Temp/xlsx_extract/xl/sharedStrings.xml", "utf8");
const strings = [...sharedXml.matchAll(/<si>(.*?)<\/si>/gs)].map((m) =>
  [...m[1].matchAll(/<t[^>]*>(.*?)<\/t>/gs)].map((t) => t[1]).join("")
);

const sheetXml = readFileSync("C:/Users/User/AppData/Local/Temp/xlsx_extract/xl/worksheets/Sheet1.xml", "utf8");
const rows = [...sheetXml.matchAll(/<row r="(\d+)"[^>]*>(.*?)<\/row>/gs)];

const data = [];
for (const [, rowNum, rowContent] of rows) {
  const cells = {};
  for (const cellMatch of rowContent.matchAll(/<c\s+([^>]*?)(?:\/>|>(.*?)<\/c>)/g)) {
    const [, attrs, inner] = cellMatch;
    const colMatch = attrs.match(/r="([A-Z]+)\d+"/);
    if (!colMatch) continue;
    const col = colMatch[1];
    const isString = /t="s"/.test(attrs);
    const vMatch = inner ? inner.match(/<v>(.*?)<\/v>/) : null;
    if (!vMatch) continue;
    cells[col] = isString ? strings[Number(vMatch[1])] : vMatch[1];
  }
  if (Object.keys(cells).length) data.push({ row: Number(rowNum), ...cells });
}

// Rows with an ISIN in column B are data rows; column A has the section header (bond type) on
// that same row OR on an earlier row (header rows span, blank A means "still in the same section
// as the last header").
let currentType = null;
const securities = [];
for (const r of data) {
  if (r.A) currentType = r.A;
  if (r.B && /^DE[0-9A-Z]{10}$/.test(r.B)) {
    securities.push({
      type: currentType, isin: r.B, coupon: r.C ?? null, issuanceDate: r.D ?? null, maturity: r.E ?? null,
      nominal20261031: r.I ? Number(r.I) : null,
    });
  }
}

console.log("total securities parsed:", securities.length);
const byType = new Map();
for (const s of securities) { if (!byType.has(s.type)) byType.set(s.type, []); byType.get(s.type).push(s); }
for (const [type, list] of byType) console.log(type, "->", list.length);

import { writeFileSync } from "node:fs";
writeFileSync("scratch_bund_securities.json", JSON.stringify(securities, null, 2));
