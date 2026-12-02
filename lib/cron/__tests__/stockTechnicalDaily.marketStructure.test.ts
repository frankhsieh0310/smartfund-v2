// 跟lib/data-platform/web/__tests__/stockService.resolveStockId.test.ts同一套慣例（純node:assert
// 腳本，用`npx tsx`直接跑，不依賴vitest——這個專案本來就沒有裝vitest）。
import assert from "node:assert/strict";
import { computeMarketStructure, computeRelativeStrength, type PricePoint } from "../stockTechnicalDaily.ts";

function test(name: string, fn: () => void) {
  try { fn(); console.log(`PASS: ${name}`); }
  catch (e) { console.log(`FAIL: ${name} — ${(e as Error).message}`); process.exitCode = 1; }
}

function day(i: number): Date { return new Date(Date.UTC(2026, 0, 1 + i)); }
function pp(i: number, close: number): PricePoint { return { date: day(i), close, high: close, low: close, volume: 1000 }; }

// Hand-verified series: rises to a local high at idx7 (15, higher than idx2's 12 -> HH), then a
// higher low at idx9 (13 > idx4's 10 -> HL) confirming an uptrend, another swing high at idx12
// (18, higher than idx7's 15 -> HH again). The decline then breaks the idx9 swing low (13) at
// idx16 while structure was still bullish -> CHoCH, then continues breaking lower -> BOS, and
// eventually a 20-day channel Breakdown.
const closes = [10, 11, 12, 11, 10, 13, 14, 15, 14, 13, 16, 17, 18, 17, 16, 14, 12, 10, 8, 6, 5];
const prices: PricePoint[] = closes.map((c, i) => pp(i, c));
const rows = computeMarketStructure(prices, 2);

test("labels a higher high once a prior swing high exists", () => {
  assert.equal(rows[7]!.hh, true);
  assert.equal(rows[7]!.label, "HH");
});

test("labels a higher low once a prior swing low exists", () => {
  assert.equal(rows[9]!.hl, true);
  assert.equal(rows[9]!.label, "HL");
});

test("flags BOS when price breaks the last swing high in a bullish structure", () => {
  assert.equal(rows[10]!.bos, true);
});

test("flags CHoCH when price breaks the last swing low while structure was bullish", () => {
  assert.equal(rows[16]!.choch, true);
});

test("flags Breakdown on a 20-day channel close break to the downside", () => {
  assert.equal(rows[19]!.breakdown, true);
});

test("does not confirm a swing within the trailing fractal window (insufficient lookahead)", () => {
  assert.equal(rows[20]!.hh, false);
  assert.equal(rows[20]!.ll, false);
});

test("relative strength returns null when the benchmark has no data for that date", () => {
  const rs = computeRelativeStrength(prices, new Map());
  assert.ok(rs.every((r) => r.rsLine === null));
});

test("relative strength is negative when the stock underperforms a flat benchmark", () => {
  const bench = new Map<string, number>();
  closes.forEach((_, i) => bench.set(day(i).toISOString().slice(0, 10), 100));
  const rs = computeRelativeStrength(prices, bench);
  assert.ok(rs[20]!.relReturn20d! < 0);
});

process.exit();
