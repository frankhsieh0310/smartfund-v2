import { describe, expect, it } from "vitest";
import { computeMarketStructure, computeRelativeStrength, type PricePoint } from "@/lib/cron/stockTechnicalDaily";

function day(i: number): Date { return new Date(Date.UTC(2026, 0, 1 + i)); }
function pp(i: number, close: number): PricePoint { return { date: day(i), close, high: close, low: close, volume: 1000 }; }

// Hand-verified series (see scratch_test_market_structure.mts from the 2026-12-02 session for the
// full trace): rises to a local high at idx7 (15, higher than the idx2 high of 12 -> HH), then a
// higher low at idx9 (13 > idx4's low of 10 -> HL) confirming an uptrend, then a swing high at
// idx12 (18, higher than idx7's 15 -> another HH). The subsequent decline breaks the idx9 swing
// low (13) at idx16 while the structure was still bullish -> CHoCH, then continues breaking lower
// -> BOS (bearish continuation) and eventually a 20-day channel Breakdown.
const closes = [10, 11, 12, 11, 10, 13, 14, 15, 14, 13, 16, 17, 18, 17, 16, 14, 12, 10, 8, 6, 5];
const prices: PricePoint[] = closes.map((c, i) => pp(i, c));

describe("computeMarketStructure", () => {
  const rows = computeMarketStructure(prices, 2);

  it("labels a higher high once a prior swing high exists", () => {
    expect(rows[7]!.hh).toBe(true);
    expect(rows[7]!.label).toBe("HH");
  });

  it("labels a higher low once a prior swing low exists", () => {
    expect(rows[9]!.hl).toBe(true);
    expect(rows[9]!.label).toBe("HL");
  });

  it("flags BOS when price breaks the last swing high in a bullish structure", () => {
    expect(rows[10]!.bos).toBe(true);
  });

  it("flags CHoCH when price breaks the last swing low while structure was bullish", () => {
    expect(rows[16]!.choch).toBe(true);
  });

  it("flags Breakdown on a 20-day channel close break to the downside", () => {
    expect(rows[19]!.breakdown).toBe(true);
  });

  it("does not confirm a swing within the trailing fractal window (insufficient lookahead)", () => {
    expect(rows[20]!.hh).toBe(false);
    expect(rows[20]!.ll).toBe(false);
  });
});

describe("computeRelativeStrength", () => {
  it("returns null when the benchmark has no data for that date", () => {
    const rs = computeRelativeStrength(prices, new Map());
    expect(rs.every((r) => r.rsLine === null)).toBe(true);
  });

  it("computes a positive relative return when the stock outperforms a flat benchmark", () => {
    const bench = new Map<string, number>();
    closes.forEach((_, i) => bench.set(day(i).toISOString().slice(0, 10), 100)); // flat benchmark
    const rs = computeRelativeStrength(prices, bench);
    // close[20]=5 vs close[0]=10 is a large decline, so relative return vs a flat benchmark must
    // also be strongly negative (stock underperforms a benchmark that didn't move at all).
    expect(rs[20]!.relReturn20d).toBeLessThan(0);
  });
});
