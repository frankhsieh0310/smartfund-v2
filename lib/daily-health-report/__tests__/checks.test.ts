import assert from "node:assert/strict";
import { checkPipelineRunLog, evaluateFreshness, checkEtfDataSourceGap, evaluateYahooTwReturnConsistency, checkFundHoldingsLag, nthTwBusinessDayOfMonth, checkStockTechnicalSevereLag, checkStockTechnicalMarketFailureStreak, type QueryFn } from "../checks.ts";

function test(name: string, fn: () => Promise<void> | void) {
  const p = Promise.resolve().then(fn);
  p.then(
    () => console.log(`PASS: ${name}`),
    (e) => { console.log(`FAIL: ${name} — ${(e as Error).message}`); process.exitCode = 1; },
  );
  return p;
}

(async () => {
  test("checkPipelineRunLog: no runs in 24h -> anomaly NO_RUN_IN_LAST_24H", async () => {
    const query: QueryFn = async () => [];
    const r = await checkPipelineRunLog(query, "SOME_JOB");
    assert.equal(r.anomaly, true);
    assert.ok(r.anomalyReasons.includes("NO_RUN_IN_LAST_24H"));
  });

  test("checkPipelineRunLog: clean runs -> no anomaly", async () => {
    const query: QueryFn = async () => [
      { status: "COMPLETED", error: null, write_error_count: "0", started_at: new Date() },
      { status: "COMPLETED", error: null, write_error_count: "0", started_at: new Date() },
    ];
    const r = await checkPipelineRunLog(query, "SOME_JOB");
    assert.equal(r.anomaly, false);
    assert.equal(r.hasRunInLast24h, true);
  });

  test("checkPipelineRunLog: one run with error -> anomaly", async () => {
    const query: QueryFn = async () => [
      { status: "FAILED", error: "boom", write_error_count: "0", started_at: new Date() },
    ];
    const r = await checkPipelineRunLog(query, "SOME_JOB");
    assert.equal(r.anomaly, true);
    assert.equal(r.errorCount24h, 1);
  });

  test("checkPipelineRunLog: write_error_count > 0 -> anomaly even if error is null", async () => {
    const query: QueryFn = async () => [
      { status: "COMPLETED", error: null, write_error_count: "5", started_at: new Date() },
    ];
    const r = await checkPipelineRunLog(query, "SOME_JOB");
    assert.equal(r.anomaly, true);
    assert.equal(r.writeErrorCount24h, 5);
  });

  // 2026-10-21: VERIFIED live case -- CLOUD_ETF_PRICE's 01:17 run failed one symbol, but the next
  // (02:17) run was clean and the symbol already had fresh data. A later clean run is evidence the
  // pipeline already self-healed; only an unresolved streak at the top (newest-first) should count.
  test("checkPipelineRunLog: an older error followed by a newer clean run -> self-healed, no anomaly", async () => {
    const query: QueryFn = async () => [
      { status: "PARTIAL", error: null, write_error_count: "0", started_at: new Date() }, // newest
      { status: "PARTIAL", error: "1 failures; e.g. YAHOO_CHART_NULL", write_error_count: "0", started_at: new Date(Date.now() - 3600_000) },
    ];
    const r = await checkPipelineRunLog(query, "SOME_JOB");
    assert.equal(r.errorCount24h, 0);
  });

  test("checkPipelineRunLog: the newest run itself still has an error -> still unresolved", async () => {
    const query: QueryFn = async () => [
      { status: "PARTIAL", error: "1 failures; e.g. YAHOO_CHART_NULL", write_error_count: "0", started_at: new Date() }, // newest
      { status: "PARTIAL", error: null, write_error_count: "0", started_at: new Date(Date.now() - 3600_000) },
    ];
    const r = await checkPipelineRunLog(query, "SOME_JOB");
    assert.equal(r.errorCount24h, 1);
    assert.equal(r.anomaly, true);
  });

  // 2026-10-21: VERIFIED live -- CLOUD_SEC_FINANCIAL_INCREMENTAL's route now reports status
  // COMPLETED when every failure is the permanent SEC_NO_CANONICAL_FACTS case (fixed in that route
  // itself), but this BENIGN_ERROR_PATTERNS entry is defense in depth for an older run's error field.
  test("checkPipelineRunLog: CLOUD_SEC_FINANCIAL_INCREMENTAL's permanent SEC_NO_CANONICAL_FACTS is benign, not an error", async () => {
    const query: QueryFn = async () => [
      { status: "COMPLETED", error: '[{"cik":"0002039972","reason":"SEC_NO_CANONICAL_FACTS"}]', write_error_count: "0", started_at: new Date() },
    ];
    const r = await checkPipelineRunLog(query, "CLOUD_SEC_FINANCIAL_INCREMENTAL");
    assert.equal(r.errorCount24h, 0);
    assert.equal(r.sourceUnavailableCount24h, 1);
    assert.equal(r.anomaly, false);
  });

  test("evaluateFreshness: no data -> anomaly NO_DATA", () => {
    const r = evaluateFreshness("test", null, 3);
    assert.equal(r.anomaly, true);
    assert.equal(r.anomalyReason, "NO_DATA");
  });

  test("evaluateFreshness: within threshold -> no anomaly", () => {
    const yesterday = new Date(Date.now() - 86400000).toISOString();
    const r = evaluateFreshness("test", yesterday, 3);
    assert.equal(r.anomaly, false);
  });

  test("evaluateFreshness: beyond threshold -> anomaly", () => {
    const old = new Date(Date.now() - 10 * 86400000).toISOString();
    const r = evaluateFreshness("test", old, 3);
    assert.equal(r.anomaly, true);
    assert.ok(r.anomalyReason?.startsWith("STALE_"));
  });

  test("checkEtfDataSourceGap: no NULL rows -> no anomaly", async () => {
    const query: QueryFn = async () => [];
    const r = await checkEtfDataSourceGap(query);
    assert.equal(r.anomaly, false);
    assert.equal(r.nullCount, 0);
  });

  test("checkEtfDataSourceGap: only the known gap (00838B) -> NOT an anomaly", async () => {
    const query: QueryFn = async () => [{ code: "00838B" }];
    const r = await checkEtfDataSourceGap(query);
    assert.equal(r.anomaly, false);
    assert.deepEqual(r.knownCodes, ["00838B"]);
    assert.deepEqual(r.newCodes, []);
  });

  test("checkEtfDataSourceGap: a new, undocumented gap alongside the known one -> anomaly, known code excluded from newCodes", async () => {
    const query: QueryFn = async () => [{ code: "00838B" }, { code: "00999Z" }];
    const r = await checkEtfDataSourceGap(query);
    assert.equal(r.anomaly, true);
    assert.deepEqual(r.newCodes, ["00999Z"]);
    assert.deepEqual(r.knownCodes, ["00838B"]);
    assert.equal(r.nullCount, 2);
  });

  test("checkEtfDataSourceGap: codes list caps at 10 for display, but nullCount reflects the true total", async () => {
    const rows = Array.from({ length: 15 }, (_, i) => ({ code: `0${1000 + i}X` }));
    const query: QueryFn = async () => rows;
    const r = await checkEtfDataSourceGap(query);
    assert.equal(r.nullCount, 15);
    assert.equal(r.codes.length, 10);
    assert.equal(r.newCodes.length, 15);
    assert.equal(r.anomaly, true);
  });

  test("evaluateYahooTwReturnConsistency: a small drift (within threshold) is not an anomaly", async () => {
    const r = evaluateYahooTwReturnConsistency([
      { code: "0050", ourReturn1y: 98.71, yahooTwReturn1y: 89.64, fetchFailed: false },
    ]);
    assert.equal(r.anomaly, false);
    assert.equal(r.mismatches.length, 0);
  });

  test("evaluateYahooTwReturnConsistency: a drift beyond the threshold IS an anomaly", async () => {
    const r = evaluateYahooTwReturnConsistency([
      { code: "006208", ourReturn1y: 108.44, yahooTwReturn1y: 89.8, fetchFailed: false },
    ]);
    assert.equal(r.anomaly, true);
    assert.equal(r.mismatches.length, 1);
    assert.ok(r.mismatches[0]!.diff! > 15);
  });

  // 2026-10-31（使用者核准定案）: 單純fetchFailed（這次抓不到，不是數值分歧）歸EXTERNAL_DELAY，
  // 不計入anomaly（anomaly專指valueMismatches，真正的數值分歧才算SYSTEM異常）——這個規則生效後
  // 這個測試原本斷言的「anomaly一定true」就過時了，改成驗證它被歸進fetchFailures、但不算anomaly。
  test("evaluateYahooTwReturnConsistency: a failed fetch is categorized as EXTERNAL_DELAY (fetchFailures), not a SYSTEM anomaly", async () => {
    const r = evaluateYahooTwReturnConsistency([
      { code: "0056", ourReturn1y: 69.38, yahooTwReturn1y: null, fetchFailed: true },
    ]);
    assert.equal(r.anomaly, false);
    assert.equal(r.fetchFailures.length, 1);
    assert.equal(r.valueMismatches.length, 0);
  });

  // 2026-10-21: VERIFIED live case -- 00990B (listed 2026-06-29, under 4 months old) has ourReturn1y
  // AND yahooTwReturn1y both null, and both sides agreeing there's no 1-year return yet is NOT a
  // mismatch. Only a one-sided null (we have a value and Yahoo doesn't, or vice versa) is a real
  // disagreement worth flagging.
  test("evaluateYahooTwReturnConsistency: both sides null (too new for a 1y return) -> no anomaly", () => {
    const r = evaluateYahooTwReturnConsistency([{ code: "00990B", ourReturn1y: null, yahooTwReturn1y: null, fetchFailed: false }]);
    assert.equal(r.anomaly, false);
  });

  test("evaluateYahooTwReturnConsistency: one side null, other has a value -> anomaly", () => {
    const r = evaluateYahooTwReturnConsistency([{ code: "0099X", ourReturn1y: 12.3, yahooTwReturn1y: null, fetchFailed: false }]);
    assert.equal(r.anomaly, true);
  });

  test("evaluateYahooTwReturnConsistency: all samples clean -> no anomaly", async () => {
    const r = evaluateYahooTwReturnConsistency([
      { code: "0050", ourReturn1y: 98.71, yahooTwReturn1y: 89.64, fetchFailed: false },
      { code: "0056", ourReturn1y: 69.38, yahooTwReturn1y: 72.07, fetchFailed: false },
    ]);
    assert.equal(r.anomaly, false);
  });

  // 2026-11-26（使用者核准，第二輪降噪）：第10個營業日計算，無假日版本——2026年11月1日是星期日，
  // Mon-Fri數到第10個交易日應該是11/13（2,3,4,5,6＝1~5；9,10,11,12,13＝6~10）。
  test("nthTwBusinessDayOfMonth: November 2026, no holidays -> 10th business day is 2026-11-13", () => {
    assert.equal(nthTwBusinessDayOfMonth(2026, 10, 10, []), "2026-11-13");
  });

  test("nthTwBusinessDayOfMonth: inserting a holiday on what would be the 8th business day pushes the 10th later", () => {
    // 不給假日版本第10個商業日=11/13；把原本第8個交易日(11/11，週三)標成假日，第10個往後推到11/16。
    assert.equal(nthTwBusinessDayOfMonth(2026, 10, 10, ["2026-11-11"]), "2026-11-16");
  });

  // 2026-11-26（使用者核准，第二輪降噪：改用官方期限「次月第10個營業日」取代日曆日15號近似值）：
  // targetMonthEnd=2026-09-30時，法定期限是10月份第10個交易日——2026年10月1日是星期四，數到
  // 第10個交易日是10/14（1,2=1~2；5,6,7,8,9=3~7；12,13,14=8~10）。
  test("checkFundHoldingsLag: before the official disclosure deadline -> window stays closed even if coverage is already high", async () => {
    const calls: unknown[][] = [];
    const query: QueryFn = async (_sql, params) => {
      calls.push(params ?? []);
      if (calls.length === 1) return [{ n: 100 }]; // total
      if (calls.length === 2) return [{ n: 80 }]; // reached -> 80% coverage, well past 50%
      throw new Error("should not query laggingCount before the deadline has passed");
    };
    const now = new Date("2026-10-10T00:00:00Z"); // 10/14之前
    const r = await checkFundHoldingsLag(query, "2026-09-30", 10, now, []);
    assert.equal(r.windowOpen, false);
    assert.equal(r.laggingCount, 0);
    assert.equal(r.anomaly, false);
  });

  test("checkFundHoldingsLag: on/after the official disclosure deadline with coverage>=50% -> window opens, lagging funds flagged", async () => {
    const calls: unknown[][] = [];
    const query: QueryFn = async (_sql, params) => {
      calls.push(params ?? []);
      if (calls.length === 1) return [{ n: 100 }]; // total
      if (calls.length === 2) return [{ n: 80 }]; // reached -> 80% coverage
      if (calls.length === 3) return [{ n: 3 }]; // laggingCount
      return [{ code: "0001", name: "測試基金", dbDate: "2026-08-31" }]; // sample
    };
    const now = new Date("2026-10-15T00:00:00Z"); // 10/14（期限）之後
    const r = await checkFundHoldingsLag(query, "2026-09-30", 10, now, []);
    assert.equal(r.windowOpen, true);
    assert.equal(r.laggingCount, 3);
    assert.equal(r.anomaly, true);
  });

  // 2026-11-27（使用者核准，上架前必修第3項）：跟checkStockTechnicalLag（只查TW、落後1天）
  // 分開的「嚴重停更」檢查，門檔10個交易日，掃全部市場。
  test("checkStockTechnicalSevereLag: no stocks past the threshold -> no anomaly, only 1 query needed", async () => {
    let calls = 0;
    const query: QueryFn = async () => { calls += 1; return [{ n: 0 }]; };
    const r = await checkStockTechnicalSevereLag(query, 10, 10);
    assert.equal(r.anomaly, false);
    assert.equal(r.laggingCount, 0);
    assert.equal(calls, 1, "should short-circuit after the count query when there's nothing to report");
  });

  test("checkStockTechnicalSevereLag: stocks past the threshold -> anomaly with per-country breakdown and sample", async () => {
    let n = 0;
    const query: QueryFn = async () => {
      n += 1;
      if (n === 1) return [{ n: 7359 }]; // count
      if (n === 2) return [{ country: "CN", n: 7359 }]; // by-country breakdown
      return [{ ticker: "000001", country: "CN", priceDate: "2026-11-26", technicalDate: "2026-07-27", sessionsBehind: 85 }]; // sample
    };
    const r = await checkStockTechnicalSevereLag(query, 10, 10);
    assert.equal(r.anomaly, true);
    assert.equal(r.laggingCount, 7359);
    assert.equal(r.thresholdTradingDays, 10);
    assert.equal(r.byCountrySample[0]?.country, "CN");
    assert.equal(r.laggingSample[0]?.sessionsBehind, 85);
  });

  test("checkStockTechnicalMarketFailureStreak: 連續2次都FAILED的市場才列出，只FAILED1次或不足2筆紀錄都不算", async () => {
    const callsByMarket: Record<string, number> = {};
    const query: QueryFn = async (sql, params) => {
      const market = (params[0] as string).replace("STOCK_TECHNICAL_DAILY_GLOBAL_", "");
      callsByMarket[market] = (callsByMarket[market] ?? 0) + 1;
      if (market === "CN") return [{ status: "FAILED", error: "DB connection refused" }, { status: "FAILED", error: "DB connection refused" }];
      if (market === "JP") return [{ status: "COMPLETED", error: null }, { status: "FAILED", error: "timeout" }]; // 最近一次成功，不算
      if (market === "KR") return [{ status: "FAILED", error: "timeout" }]; // 只有1筆紀錄，不足2筆
      return [{ status: "COMPLETED", error: null }, { status: "COMPLETED", error: null }];
    };
    const r = await checkStockTechnicalMarketFailureStreak(query, ["US", "CN", "JP", "KR"], 2);
    assert.equal(r.minConsecutiveRuns, 2);
    assert.equal(r.failingMarkets.length, 1);
    assert.equal(r.failingMarkets[0]?.market, "CN");
    assert.equal(r.failingMarkets[0]?.lastError, "DB connection refused");
    assert.equal(r.failingMarkets[0]?.consecutiveFailedRuns, 2);
  });

  test("checkFundHoldingsLag: exactly on the deadline day itself still counts as past -- not off-by-one", async () => {
    let n = 0;
    const counted: QueryFn = async () => {
      n += 1;
      if (n === 1) return [{ n: 100 }];
      if (n === 2) return [{ n: 50 }]; // 正好50%，邊界值
      return [{ n: 0 }];
    };
    const now = new Date("2026-10-14T00:00:00Z"); // 期限當天
    const r = await checkFundHoldingsLag(counted, "2026-09-30", 10, now, []);
    assert.equal(r.windowOpen, true);
  });
})();
