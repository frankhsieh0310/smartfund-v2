// 跟lib/data-platform/web/__tests__/stockService.resolveStockId.test.ts同一套慣例（純node:assert
// 腳本，用`npx tsx`直接跑，不依賴vitest——這個專案本來就沒有裝vitest，之前用vitest語法寫的測試
// 檔從來沒有真的能被執行）。
import assert from "node:assert/strict";
import { familyBaseName } from "../issuerMonthlyHoldingsWriter.ts";

function test(name: string, fn: () => void) {
  try { fn(); console.log(`PASS: ${name}`); }
  catch (e) { console.log(`FAIL: ${name} — ${(e as Error).message}`); process.exitCode = 1; }
}

test("groups multi-class funds under the same family regardless of class/currency suffix", () => {
  const family = [
    "國泰國泰基金-新台幣A(不配息)",
    "國泰國泰基金-新台幣B(配息)",
    "國泰國泰基金-新台幣NB(配息)",
    "國泰國泰基金-新台幣I",
    "國泰國泰基金-A類型(台幣)",
    "國泰國泰基金-B配息(台幣)(基金之配息來源可能為本金)",
  ];
  const bases = new Set(family.map(familyBaseName));
  assert.equal(bases.size, 1);
});

test("does not merge genuinely different funds", () => {
  assert.notEqual(familyBaseName("國泰大中華基金"), familyBaseName("國泰科技生化基金"));
  assert.notEqual(familyBaseName("國泰小龍基金-新台幣A"), familyBaseName("國泰科技生化基金"));
});

test("leaves a name with no trailing class suffix (no hyphen) unchanged", () => {
  assert.equal(familyBaseName("國泰大中華基金"), "國泰大中華基金");
});

process.exit();
