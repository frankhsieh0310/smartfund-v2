import { describe, expect, it } from "vitest";
import { familyBaseName } from "@/lib/cloud-ingestion/issuerMonthlyHoldingsWriter";

describe("familyBaseName", () => {
  it("groups multi-class funds under the same family regardless of class/currency suffix", () => {
    const family = [
      "國泰國泰基金-新台幣A(不配息)",
      "國泰國泰基金-新台幣B(配息)",
      "國泰國泰基金-新台幣NB(配息)",
      "國泰國泰基金-新台幣I",
      "國泰國泰基金-A類型(台幣)",
      "國泰國泰基金-B配息(台幣)(基金之配息來源可能為本金)",
    ];
    const bases = new Set(family.map(familyBaseName));
    expect(bases.size).toBe(1);
  });

  it("does not merge genuinely different funds", () => {
    expect(familyBaseName("國泰大中華基金")).not.toBe(familyBaseName("國泰科技生化基金"));
    expect(familyBaseName("國泰小龍基金-新台幣A")).not.toBe(familyBaseName("國泰科技生化基金"));
  });

  it("leaves a name with no trailing class suffix (no hyphen) unchanged", () => {
    expect(familyBaseName("國泰大中華基金")).toBe("國泰大中華基金");
  });
});
