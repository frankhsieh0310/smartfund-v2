import { fetchIsharesHoldings } from "./lib/cloud-ingestion/globalEtfHoldings.ts";

for (const product of [
  { code: "IVV", sourceUrl: "https://www.ishares.com/us/products/239726/ishares-core-s-p-500-etf/latest-holdings.csv" },
  { code: "IWM", sourceUrl: "https://www.ishares.com/us/products/239710/ishares-russell-2000-etf/latest-holdings.csv" },
]) {
  try {
    const result = await fetchIsharesHoldings(product);
    console.log(`=== ${product.code} ===`);
    console.log("asOfIso:", result.asOfIso, "rows:", result.rows.length);
    console.log("top5:", JSON.stringify(result.rows.slice(0, 5).map((r) => ({ ticker: r.ticker, name: r.name, weight: r.weight })), null, 2));
  } catch (e) {
    console.log(`=== ${product.code} FAILED ===`, e.message);
  }
}
