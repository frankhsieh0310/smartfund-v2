// Regression test for the 2026-11-28 "one fund's readback mismatch wrongly fails its whole inner
// batch" bug in runMoneydjBatchGrouped() (app/api/cron/cloud-moneydj-fund/route.ts) and
// persistMoneydjDisclosureBatch() (lib/cloud-ingestion/moneydjFundDisclosure.ts).
//
// VERIFIED in Production (read-only SELECT against production_scheduler_runs + holdings, 2026-11-28):
// the 10:00:53 UTC CLOUD_MONEYDJ_FUND run reported 3 different moneydj_codes as failed with the
// IDENTICAL reason string "Error: MONEYDJ_DISCLOSURE_READBACK_FAILED:f779ecf2-c88a-4ae9-a627-424c033778e4":
//   - ACFH105 (復華美國標普500低波動指數基金, fund_id = f779ecf2-...): genuinely wrong -- its latest
//     filing (moneydj:acfh105:2026-10-31) has 12 holdings rows in the DB, not the 10 the disclosure
//     actually contained (duplicate-rank rows from MoneyDJ's own tie-break reordering across repeat
//     fetches within the same month -- a separate, documented root cause; see this file's CLAUDE.md
//     entry and the 2026-11-28 comment in moneydjFundDisclosure.ts).
//   - ACCP42 (瀚亞非洲基金-南非幣...) and FLZO9 (富蘭克林坦伯頓...): VERIFIED their latest filing rows
//     in the DB exactly match their disclosure.holdings.length (10 each) -- they were written
//     correctly. They were ONLY reported as "failed" because persistMoneydjDisclosureBatch() threw on
//     the FIRST mismatching fundId (ACFH105) in the inner batch, aborting the readback loop before
//     checking the rest, and the route's flush() catch block then blamed the ENTIRE inner batch
//     (every fund buffered in that flush, regardless of whether its own readback actually matched)
//     with that one fund's error message.
//
// This test drives persistMoneydjDisclosureBatch's *contract* via a fake persistBatch (no DB) that
// mirrors the real function's new behaviour (never throws for a readback mismatch; returns
// per-fund readbackOk) and asserts runMoneydjBatchGrouped's flush() now attributes failure only to
// the fund that actually mismatched -- the other two are counted as succeeded, exactly reproducing
// the real ACFH105/ACCP42/FLZO9 case with the real moneydj codes and fund ids above.
import assert from "node:assert/strict";
import { runMoneydjBatchGrouped } from "../../app/api/cron/cloud-moneydj-fund/route";

type Fund = { fundId: string; moneydjCode: string; canonicalName: string; portfolioKey: string };

function makeDisclosure(n: number) {
  return {
    url: "https://www.moneydj.com/x",
    date: "2026-10-31",
    holdings: Array.from({ length: n }, (_, i) => ({
      name: `H${i}`,
      weight: 1,
      country: null,
      rawName: `H${i}`,
    })),
    scope: n === 10 ? ("TOP_10_DISCLOSED" as const) : ("OTHER_PARTIAL_DISCLOSURE" as const),
  };
}

async function main() {
  const acfh105: Fund = { fundId: "f779ecf2-c88a-4ae9-a627-424c033778e4", moneydjCode: "ACFH105", canonicalName: "復華美國標普500低波動指數基金", portfolioKey: "f779ecf2-c88a-4ae9-a627-424c033778e4" };
  const accp42: Fund = { fundId: "28517858-34c2-4499-8f22-09d21481d49d", moneydjCode: "ACCP42", canonicalName: "瀚亞非洲基金-南非幣(本基金之配息來源可能為本金)", portfolioKey: "28517858-34c2-4499-8f22-09d21481d49d" };
  const flzo9: Fund = { fundId: "7db51a1b-dea4-4bdf-b53b-dddc2a13db6c", moneydjCode: "FLZO9", canonicalName: "富蘭克林坦伯頓全球投資系列－公司債基金美元F穩定月配股", portfolioKey: "7db51a1b-dea4-4bdf-b53b-dddc2a13db6c" };
  const codes = [accp42, acfh105, flzo9]; // order mirrors how a cursor-ordered batch could interleave them

  const disclosureByFund = new Map([
    [accp42.fundId, makeDisclosure(10)],
    [acfh105.fundId, makeDisclosure(10)], // disclosure itself is fine -- 10 holdings fetched
    [flzo9.fundId, makeDisclosure(10)],
  ]);

  // Fake DB state: ACFH105's filing already has 12 rows persisted (the duplicate-rank bug), the
  // other two have exactly 10 -- matching what was VERIFIED live in Production.
  const persistedRowCountByFund = new Map([
    [accp42.fundId, 10],
    [acfh105.fundId, 12],
    [flzo9.fundId, 10],
  ]);

  const outcome = await runMoneydjBatchGrouped(codes, {
    cursor: "",
    startedMs: 0,
    timeBudgetMs: 999_999,
    innerBatchSize: 20, // all 3 land in the same inner batch/transaction, like the real 10:00:53 run
    now: () => 0,
    sleep: async () => {},
    fetchOne: async (fund) => ({ disclosure: disclosureByFund.get(fund.fundId)! }),
    // Mirrors the FIXED persistMoneydjDisclosureBatch contract: checks every item's readback, never
    // throws for a mismatch, reports readbackOk per fund.
    persistBatch: async (items) =>
      items.map(({ fund, disclosure }) => {
        const rowsPersisted = persistedRowCountByFund.get(fund.fundId)!;
        return { fundId: fund.fundId, rowsPersisted, isNewMonth: true, readbackOk: rowsPersisted === disclosure.holdings.length };
      }),
    onProgress: async () => {},
  });

  // The core regression assertion: only ACFH105 (the one whose own readback actually mismatched)
  // is counted as failed. ACCP42 and FLZO9 must NOT be collateral damage.
  assert.equal(outcome.failed, 1, `expected exactly 1 genuine failure (ACFH105), got ${outcome.failed}`);
  assert.equal(outcome.failures.length, 1);
  assert.equal(outcome.failures[0]?.code, "ACFH105");
  assert.match(outcome.failures[0]?.reason ?? "", /MONEYDJ_DISCLOSURE_READBACK_FAILED:f779ecf2-c88a-4ae9-a627-424c033778e4/);
  // ACCP42 and FLZO9 both persisted correctly -- counted toward updatedFunds, not failed.
  assert.equal(outcome.updatedFunds, 2, "ACCP42 and FLZO9 must be counted as successfully updated, not failed");
  assert.equal(outcome.attempted, 3);
  console.log("READBACK_FAILURE_ISOLATED_TO_OFFENDING_FUND: PASS (failed=1 [ACFH105], updated=2 [ACCP42, FLZO9])");

  // Sanity check against the OLD (buggy) behaviour this replaces: if persistBatch instead threw on
  // the first mismatch (old contract), flush()'s catch would mark all 3 as failed. Confirm the new
  // code path no longer does that by asserting failed !== codes.length.
  assert.notEqual(outcome.failed, codes.length, "must not regress to blaming the whole inner batch for one fund's mismatch");
}

main()
  .then(() => console.log("MONEYDJ_FUND_BATCH_READBACK_ISOLATION: PASS"))
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
