import { searchMoneydjByName, fetchMoneydjNav } from "./lib/cloud-ingestion/moneydjFundNav.ts";

const hits = await searchMoneydjByName("國泰主順位資產抵押非投資等級債券基金");
console.log("hits:", hits.length);
console.log(hits.slice(0, 5));

if (hits.length) {
  const r = await fetchMoneydjNav(hits[0].detailUrl);
  console.log("name:", r.name);
  console.log("points:", r.points.length, r.points[0], r.points.at(-1));
}
process.exit(0);
