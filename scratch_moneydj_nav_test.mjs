import { searchMoneydjByName, fetchMoneydjNav } from "./lib/cloud-ingestion/moneydjFundNav.ts";

const hits = await searchMoneydjByName("國泰主順位資產抵押非投資等級債券基金");
console.log("hits:", hits.length);
console.log(hits.slice(0, 3));

const r = await fetchMoneydjNav("https://www.moneydj.com/funddj/ya/yp010000.djhtm?a=ACTR29");
console.log("name:", r.name);
console.log("points:", r.points.length, r.points[0], r.points.at(-1));
