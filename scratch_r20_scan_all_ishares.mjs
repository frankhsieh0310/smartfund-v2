import { fetchIsharesHoldings, getIsharesUniverse } from "./lib/cloud-ingestion/globalEtfHoldings.ts";
import { writeFileSync } from "node:fs";

const universe = getIsharesUniverse();
console.error("universe size:", universe.length);

const results = [];
for (const product of universe) {
  try {
    const r = await fetchIsharesHoldings(product);
    results.push({ code: product.code, ok: true, asOfIso: r.asOfIso, rows: r.rows.length });
  } catch (e) {
    results.push({ code: product.code, ok: false, error: e.message });
  }
  await new Promise((res) => setTimeout(res, 400));
}

writeFileSync("scratch_r20_ishares_scan_result.json", JSON.stringify(results, null, 2));
const ok = results.filter((r) => r.ok);
const fail = results.filter((r) => !r.ok);
console.error(`done: ${ok.length} ok, ${fail.length} fail`);
console.error("failures:", JSON.stringify(fail, null, 2));
