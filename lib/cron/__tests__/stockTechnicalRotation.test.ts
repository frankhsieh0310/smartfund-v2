// 2026-11-27（使用者核准，第三次核正：避免單一持續失敗市場拖累其他15個市場）。用純邏輯
// (pickNextMarket/decideRotationOutcome)模擬整個輪轉過程，不需要真的連資料庫——用一個
// in-memory物件模擬route.ts會寫到DB的狀態(lastCompletedMarket + 每個市場的連續失敗次數)，
// 重播很多次invocation，驗證兩個使用者要求的場景：
//   1. 某一個市場一直失敗，其他市場當天還是會被處理到（不會被卡死）。
//   2. 某個市場先失敗幾次、之後成功，會正常推進、失敗streak歸零。
import assert from "node:assert/strict";
import { pickNextMarket, decideRotationOutcome, MAX_CONSECUTIVE_ATTEMPTS } from "../stockTechnicalRotation.ts";

function test(name: string, fn: () => void) {
  try {
    fn();
    console.log(`PASS: ${name}`);
  } catch (e) {
    console.log(`FAIL: ${name} — ${(e as Error).message}`);
    process.exitCode = 1;
  }
}

/** 模擬一整天18次invocation，market -> 是否該次成功的判斷函式由呼叫端提供(shouldSucceed)。
 * 回傳每個市場實際被"處理"(嘗試)到的次數。 */
function simulateDay(markets: readonly string[], invocations: number, shouldSucceed: (market: string, attemptNumberForThisMarket: number) => boolean) {
  let lastCompleted: string | null = null;
  const failureCounts = new Map<string, number>();
  const processedCounts = new Map<string, number>();
  const attemptNumberByMarket = new Map<string, number>();

  for (let i = 0; i < invocations; i++) {
    const market = pickNextMarket(markets, lastCompleted);
    processedCounts.set(market, (processedCounts.get(market) ?? 0) + 1);
    const attemptNumber = (attemptNumberByMarket.get(market) ?? 0) + 1;
    attemptNumberByMarket.set(market, attemptNumber);

    const succeeded = shouldSucceed(market, attemptNumber);
    const outcome = decideRotationOutcome(succeeded, failureCounts.get(market) ?? 0);
    failureCounts.set(market, outcome.consecutiveFailures);
    if (outcome.shouldAdvance) lastCompleted = market;
  }
  return { processedCounts, failureCounts };
}

test("持續失敗的市場不會擋住其他15個市場：16個市場、18次invocation，CN永遠失敗，其餘15個市場當天都至少被處理到一次", () => {
  const markets = ["US", "CN", "JP", "KR", "HK", "AU", "SG", "SE", "ES", "IT", "DE", "GB", "FR", "NL", "CH", "CA"];
  const { processedCounts } = simulateDay(markets, 18, (market) => market !== "CN");

  for (const market of markets) {
    if (market === "CN") continue;
    assert.ok(
      (processedCounts.get(market) ?? 0) >= 1,
      `${market}當天完全沒被處理到——CN持續失敗不該拖累其他市場`,
    );
  }
  // CN本身應該在每次輪到時都用完3次重試額度才讓出位置（不是卡住不放）。
  assert.ok((processedCounts.get("CN") ?? 0) >= MAX_CONSECUTIVE_ATTEMPTS, "CN應該至少被嘗試滿3次（第一次+2次重試）才放手");
});

test("暫時失敗後成功：連續失敗2次、第3次成功，shouldAdvance=true且consecutiveFailures歸零", () => {
  let failures = 0;
  let outcome = decideRotationOutcome(false, failures); // 第1次失敗
  failures = outcome.consecutiveFailures;
  assert.equal(failures, 1);
  assert.equal(outcome.shouldAdvance, false, "第1次失敗(共1次)不該推進，應該重試同一市場");

  outcome = decideRotationOutcome(false, failures); // 第2次失敗
  failures = outcome.consecutiveFailures;
  assert.equal(failures, 2);
  assert.equal(outcome.shouldAdvance, false, "第2次失敗(共2次)仍不該推進，還有1次重試額度");

  outcome = decideRotationOutcome(true, failures); // 第3次嘗試成功
  assert.equal(outcome.shouldAdvance, true, "成功後應該推進到下一個市場");
  assert.equal(outcome.consecutiveFailures, 0, "成功後失敗streak應該歸零");
});

test("連續失敗達上限(3次)後仍然推進，不會無限卡在同一個市場", () => {
  let failures = 0;
  let outcome;
  for (let i = 0; i < MAX_CONSECUTIVE_ATTEMPTS; i++) {
    outcome = decideRotationOutcome(false, failures);
    failures = outcome.consecutiveFailures;
  }
  assert.equal(failures, MAX_CONSECUTIVE_ATTEMPTS);
  assert.equal(outcome!.shouldAdvance, true, `達到${MAX_CONSECUTIVE_ATTEMPTS}次連續失敗後應該推進，不能繼續卡住`);
});

test("pickNextMarket: 固定順序往後推進、wrap回第一個", () => {
  const markets = ["US", "CN", "JP"];
  assert.equal(pickNextMarket(markets, null), "US");
  assert.equal(pickNextMarket(markets, "US"), "CN");
  assert.equal(pickNextMarket(markets, "JP"), "US"); // wrap
  assert.throws(() => pickNextMarket([], null), /EMPTY_MARKET_LIST/);
});
