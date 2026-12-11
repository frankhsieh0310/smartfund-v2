import { fetchFundClearNavHistory } from "./lib/cloud-ingestion/fundClearNav.ts";

const r = await fetchFundClearNavHistory("00647807A");
console.log("name:", r.name);
console.log("points:", r.points.length, "first:", r.points[0], "last:", r.points.at(-1));
process.exit(0);
