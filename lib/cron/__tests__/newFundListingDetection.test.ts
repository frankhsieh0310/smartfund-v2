// 2026-11-26（使用者核准，修正改名偵測誤報後的回歸測試）：確認這11檔已核對過的假警報taxId
// 都在抑制清單裡，而且清單沒有不小心連帶抑制到其他不相關的taxId（避免這個修正把真正的改名
// 偵測機制整個關掉）。這個模組本身重度依賴@/lib/prisma跟即時HTTP抓取（fetchTdccNavCsv等），
// 沒有既有的純函式單元測試基礎設施可以mock整條pipeline——這裡只測試這次修正加的那個抑制
// 清單本身（純常數比對，不需要mock任何東西），比起不測或花大量時間重新架構整個模組的
// 可測試性更務實。
import assert from "node:assert/strict";
import { CONFIRMED_FALSE_POSITIVE_RENAME_TAX_IDS } from "../newFundListingDetection.ts";

function test(name: string, fn: () => void) {
  try {
    fn();
    console.log(`PASS: ${name}`);
  } catch (e) {
    console.log(`FAIL: ${name} — ${(e as Error).message}`);
    process.exitCode = 1;
  }
}

test("CONFIRMED_FALSE_POSITIVE_RENAME_TAX_IDS: all 11 2026-11-26核對過的假警報taxId都在清單裡", () => {
  const expected = [
    "FSIFAG4", "FSIFASB", "FSIFEMFB", "FSIFGEML4", "FSIFIS1", "FSIFIS3", "FSIFSMG1",
    "IE00B7XCGB41",
    "LU1884790905", "LU1884791200", "LU1884791465",
  ];
  assert.equal(CONFIRMED_FALSE_POSITIVE_RENAME_TAX_IDS.size, 11);
  for (const id of expected) {
    assert.ok(CONFIRMED_FALSE_POSITIVE_RENAME_TAX_IDS.has(id), `missing ${id}`);
  }
});

test("CONFIRMED_FALSE_POSITIVE_RENAME_TAX_IDS: 不相關的taxId（例如之前VERIFIED過的富蘭克林案例）不在清單裡，不會被誤抑制", () => {
  // 0815/2201是富蘭克林坦伯頓全球平衡基金Qdis→Mdis那個真改名案例的代碼（見
  // review-output/2026-11-16_combined_franklin_rename_and_top10_ddl_REVIEWED.sql），那個是
  // 真的改名，不該被這份清單攔住。
  assert.equal(CONFIRMED_FALSE_POSITIVE_RENAME_TAX_IDS.has("0815"), false);
  assert.equal(CONFIRMED_FALSE_POSITIVE_RENAME_TAX_IDS.has("2201"), false);
});
