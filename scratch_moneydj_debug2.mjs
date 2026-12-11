import { extractShareClassTokenLoose, extractCurrency } from "./lib/cloud-ingestion/moneydjMatch.ts";

const target = "國泰主順位資產抵押非投資等級債券基金-新台幣B(配息)";
console.log("target currency:", extractCurrency(target), "class:", extractShareClassTokenLoose(target));
const cand = "國泰主順位資產抵押非投資等級債券基金-B配息(台幣)(基金之配息來源可能為本金)-國泰投信";
console.log("cand currency:", extractCurrency(cand), "class:", extractShareClassTokenLoose(cand));
