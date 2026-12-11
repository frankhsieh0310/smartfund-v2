// 剩餘130檔（涵蓋使用者說的114檔，含重試先前16檔NO_SEARCH_HIT/NO_CANDIDATE/
// ATTRIBUTE_UNRESOLVED——沒有保留原始20檔的清單，重試這些是無害的、結果一樣可信）：
// 用官方基金資訊觀測站搜尋+比對+抓完整歷史淨值（五年範圍按鈕）。每檔之間2秒保守間隔。
import fs from "fs";
import { searchFundClearByName, fetchFundClearNavHistory } from "./lib/cloud-ingestion/fundClearNav.ts";
import { matchFundClearCandidate } from "./lib/cloud-ingestion/fundClearMatch.ts";

const funds = JSON.parse(fs.readFileSync("./scratch_remaining_funds.json", "utf8"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const results = [];
const outPath = "./scratch_fundclear_batch_results.json";

function saveProgress() {
  fs.writeFileSync(outPath, JSON.stringify(results, null, 2));
}

for (let i = 0; i < funds.length; i++) {
  const f = funds[i];
  const log = (msg) => console.error(`[${i + 1}/${funds.length}] ${f.name}: ${msg}`);
  try {
    // 用名稱的「基金家族」核心字串搜尋（去掉級別/幣別/類型/括號這些容易讓搜尋失敗的尾綴），
    // 退而求其次再試完整名稱。
    const core = f.name.replace(/[（(][^）)]*[）)]/g, "").replace(/[-－].*$/, "").trim();
    let hits = await searchFundClearByName(core);
    await sleep(2000);
    if (hits.length === 0 && core !== f.name) {
      hits = await searchFundClearByName(f.name);
      await sleep(2000);
    }
    if (hits.length === 0) {
      log("NO_SEARCH_HIT");
      results.push({ id: f.id, name: f.name, status: "NO_SEARCH_HIT" });
      saveProgress();
      continue;
    }

    const candidates = [];
    for (const h of hits) {
      try {
        const detail = await fetchFundClearNavHistory(h.code);
        candidates.push({ code: h.code, detailName: detail.name, points: detail.points });
      } catch (e) {
        log(`detail fetch failed for ${h.code}: ${e.message}`);
      }
      await sleep(2000);
    }
    if (candidates.length === 0) {
      log("NO_CANDIDATE_DETAIL_FETCHABLE");
      results.push({ id: f.id, name: f.name, status: "NO_SEARCH_HIT" });
      saveProgress();
      continue;
    }

    const outcome = matchFundClearCandidate(f.name, candidates.map((c) => ({ code: c.code, detailName: c.detailName })));
    if (outcome.status !== "MATCHED") {
      log(outcome.status);
      results.push({ id: f.id, name: f.name, status: outcome.status, candidateCodes: hits.map((h) => h.code) });
      saveProgress();
      continue;
    }
    const matched = candidates.find((c) => c.code === outcome.code);
    log(`MATCHED ${outcome.code} (${matched.points.length} points)`);
    results.push({
      id: f.id, name: f.name, status: "MATCHED", code: outcome.code,
      detailName: matched.detailName, points: matched.points,
    });
    saveProgress();
  } catch (e) {
    log(`ERROR ${e.message}`);
    results.push({ id: f.id, name: f.name, status: "ERROR", error: String(e.message || e) });
    saveProgress();
  }
}

console.error("DONE. total:", results.length);
process.exit(0);
