// 2026-11-29（使用者核准，新加坡大華黃金及綜合基金重複被discovery加回根因修正）：鎖住
// discoverNewMappings()不會把lib/known-fund-exceptions.ts裡的已知例外基金當成候選重新搜尋。
// 真實事故：2026-11-29 02:45:41Z這一輪OFFSHORE_NAV_SYNC把使用者當天上午剛手動移除的這檔
// 基金重新寫回Yahoo mapping（checkpoint updated_at 02:45:42.582Z）——驗證方式是連fetch都
// 不應該被呼叫到（候選在送進searchYahooFund之前就該被濾掉），不只是檢查結果。
import assert from "node:assert/strict";
import { discoverNewMappings } from "../discoverMapping.ts";
import { KNOWN_UNRESOLVABLE_FUND_IDS } from "../../known-fund-exceptions.ts";

const GOLD_FUND_ID = "2cd4c4c8-32b7-4cea-8ad0-bb43730e6de5";

function test(name: string, fn: () => void | Promise<void>) {
  const run = async () => {
    try { await fn(); console.log(`PASS: ${name}`); }
    catch (e) { console.log(`FAIL: ${name} — ${(e as Error).stack ?? e}`); process.exitCode = 1; }
  };
  pending.push(run());
}
const pending: Promise<void>[] = [];

test("KNOWN_UNRESOLVABLE_FUND_IDS actually contains the gold fund (sanity check for the real-world id)", () => {
  assert.ok(KNOWN_UNRESOLVABLE_FUND_IDS.has(GOLD_FUND_ID));
});

test("discoverNewMappings: a known-unresolvable fund is excluded before any Yahoo search is attempted", async () => {
  let fetchCalls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
    fetchCalls += 1;
    return originalFetch(...args);
  }) as typeof fetch;

  const query = async (sql: string) => {
    if (sql.includes("tw_purchasable_classification")) {
      return [{ id: GOLD_FUND_ID, code: "", name: "新加坡大華黃金及綜合基金(美元)", currency: "USD" }];
    }
    return [];
  };

  try {
    const result = await discoverNewMappings(query, [], 10_000, 0, new Set());
    assert.equal(fetchCalls, 0, "known-unresolvable fund must be filtered out before any network call");
    assert.deepEqual(result.discovered, []);
    assert.deepEqual(result.unresolved, []);
    assert.deepEqual(result.attemptedThisRun, []);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("discoverNewMappings: a non-excluded fund is still attempted normally (exclusion is targeted, not blanket)", async () => {
  let fetchCalls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    return new Response(JSON.stringify({ data: { funds: [] } }), { status: 200 });
  }) as typeof fetch;

  const query = async (sql: string) => {
    if (sql.includes("tw_purchasable_classification")) {
      return [{ id: "some-other-fund-id", code: "ABC", name: "某檔完全不同的基金", currency: "USD" }];
    }
    return [];
  };

  try {
    const result = await discoverNewMappings(query, [], 10_000, 0, new Set());
    assert.equal(fetchCalls, 1, "a fund NOT in the known-exceptions list must still be attempted");
    assert.deepEqual(result.attemptedThisRun, ["some-other-fund-id"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

await Promise.all(pending);
