import { matchMoneydjCandidate } from "./lib/cloud-ingestion/moneydjMatch.ts";

const target = "國泰主順位資產抵押非投資等級債券基金-新台幣B(配息)";
const candidates = [
  { code: "ACTR32", detailName: "國泰主順位資產抵押非投資等級債券基金-NB配息(台幣)(基金之配息來源可能為本金)-國泰投信" },
  { code: "ACTR28", detailName: "國泰主順位資產抵押非投資等級債券基金-A不配息(台幣)(基金之配息來源可能為本金)-國泰投信" },
  { code: "ACTR29", detailName: "國泰主順位資產抵押非投資等級債券基金-B配息(台幣)(基金之配息來源可能為本金)-國泰投信" },
  { code: "ACTR30", detailName: "國泰主順位資產抵押非投資等級債券基金-A不配息(美元)(基金之配息來源可能為本金)-國泰投信" },
  { code: "ACTR31", detailName: "國泰主順位資產抵押非投資等級債券基金-B配息(美元)(基金之配息來源可能為本金)-國泰投信" },
];
console.log(matchMoneydjCandidate(target, candidates));
