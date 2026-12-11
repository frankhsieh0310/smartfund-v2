import { getStockDetail } from "./lib/data-platform/web/stockService";

async function main() {
  try {
    const r = await getStockDetail("cc3a32e6-6770-4b5c-bbb1-c73eabf33290");
    console.log("SUCCESS", JSON.stringify(r).slice(0, 500));
  } catch (e) {
    console.error("ERROR:", e);
  }
}
main();
