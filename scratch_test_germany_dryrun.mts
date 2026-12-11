import * as XLSX from "xlsx";

const DE_FINANZAGENTUR_LIST_URL = "https://www.deutsche-finanzagentur.de/fileadmin/user_upload/Institutionelle-investoren/berichtswesen/einzelaufstellung_en.xlsx";
const DE_TENOR_SECURITY_CLASS: Array<[string, string, string]> = [
  ["2Y", "A610", "Federal Treasury notes"],
  ["5Y", "A620", "Federal notes"],
  ["10Y", "A630", "10-year Federal bonds"],
  ["30Y", "A640", "30-year Federal bonds"],
];

type DeSecurityRow = { type: string; isin: string; issuanceDate: string; outstandingLatest: number | null };

function parseFinanzagenturSecurities(buf: ArrayBuffer): DeSecurityRow[] {
  const wb = XLSX.read(buf, { type: "buffer" });
  const sheet = wb.Sheets[wb.SheetNames[0]];
  const grid: unknown[][] = XLSX.utils.sheet_to_json(sheet, { header: 1, raw: true });
  const rows: DeSecurityRow[] = [];
  let currentType: string | null = null;
  for (const r of grid) {
    const [a, b, , d, , , , , i] = r as unknown[];
    if (typeof a === "string" && a.trim()) currentType = a.trim();
    if (typeof b === "string" && /^DE[0-9A-Z]{10}$/.test(b)) {
      const issuanceDate = typeof d === "string" ? d : null;
      const outstanding = typeof i === "number" ? i : null;
      if (currentType && issuanceDate) rows.push({ type: currentType, isin: b, issuanceDate, outstandingLatest: outstanding });
    }
  }
  return rows;
}

async function fetchIsinYield(isin: string, securityClass: string, sinceDate: string | null) {
  const url = `https://api.statistiken.bundesbank.de/rest/data/BBSSY/D.REN.EUR.${securityClass}.${isin}.A?startPeriod=${sinceDate ?? "2026-08-01"}`;
  const res = await fetch(url, { headers: { Accept: "application/xml", "User-Agent": "SmartFund Government Yield/1.0" }, signal: AbortSignal.timeout(45_000) });
  if (!res.ok) throw new Error(`BUNDESBANK_HTTP_${res.status}`);
  const xml = await res.text();
  const out: Array<{ observationDate: string; value: number }> = [];
  for (const m of xml.matchAll(/<generic:ObsDimension value="(\d{4}-\d{2}-\d{2})"\s*\/?>(?:<\/generic:ObsDimension>)?<generic:ObsValue value="([\d.]+)"/g)) {
    const [, observationDate, valueStr] = m;
    const value = Number(valueStr);
    if (Number.isFinite(value)) out.push({ observationDate, value });
  }
  return out;
}

async function main() {
  const listRes = await fetch(DE_FINANZAGENTUR_LIST_URL, { headers: { "User-Agent": "SmartFund Government Yield/1.0" } });
  console.log("list fetch status:", listRes.status);
  const securities = parseFinanzagenturSecurities(await listRes.arrayBuffer());
  console.log("total securities parsed:", securities.length);

  for (const [tenor, securityClass, typeLabel] of DE_TENOR_SECURITY_CLASS) {
    const candidates = securities.filter((s) => s.type === typeLabel && (s.outstandingLatest ?? 0) > 0);
    candidates.sort((a, b) => (a.issuanceDate < b.issuanceDate ? 1 : -1));
    const benchmark = candidates[0];
    console.log(tenor, "benchmark:", benchmark);
    if (benchmark) {
      const points = await fetchIsinYield(benchmark.isin, securityClass, "2026-11-25");
      console.log(tenor, "yield points (since 2026-11-25):", JSON.stringify(points));
    }
    await new Promise((r) => setTimeout(r, 400));
  }
}
main().catch((e) => { console.error(e); process.exit(1); });
