import fs from "fs";
import { fetchFundClearNavHistory } from "./lib/cloud-ingestion/fundClearNav.ts";

const targets = [
  { id: "be1fde6a-d73d-43e3-a75f-61764c0d2fd1", code: "00666888A", name: "富邦景氣循環多元資產組合基金-A新臺幣", existingMinDate: "2026-10-20" },
  { id: "91eca8de-d595-4d6c-a0e7-03b6c033704b", code: "26257384A", name: "瀚亞全球非投資等級債券基金A-新台幣", existingMinDate: "2026-10-19" },
  { id: "32b495da-788d-4a25-bee7-35bcc6a8083a", code: "93101355B", name: "聯邦臺灣精選收益多重資產基金-B新臺幣", existingMinDate: "2026-10-20" },
  { id: "aa755667-f10c-4dd7-8a17-030702c8c31c", code: "00647807A", name: "富邦標普500指數基金-A類型(新臺幣)", existingMinDate: "2026-10-19" },
];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
for (const t of targets) {
  const r = await fetchFundClearNavHistory(t.code);
  const newPoints = r.points.filter((p) => p.date < t.existingMinDate);
  console.error(t.name, t.code, "total scraped:", r.points.length, "new (before existing min):", newPoints.length, "earliest:", r.points[0]?.date);
  results.push({ ...t, detailName: r.name, newPoints });
  await sleep(2000);
}
fs.writeFileSync("./scratch_first4_backfill.json", JSON.stringify(results, null, 2));
