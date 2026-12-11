import { computeMarketStructure, computeRelativeStrength, type PricePoint } from "./lib/cron/stockTechnicalDaily";

function day(i: number): Date { return new Date(Date.UTC(2026, 0, 1 + i)); }
function pp(i: number, close: number, high?: number, low?: number): PricePoint {
  return { date: day(i), close, high: high ?? close, low: low ?? close, volume: 1000 };
}

// Hand-built uptrend-then-reversal series:
// idx:  0  1  2  3  4  5  6  7  8  9 10 11 12 13 14 15 16 17 18 19 20
// close:10 11 12 11 10 13 14 15 14 13 16 17 18 17 16 14 12 10  8  6  5
const closes = [10,11,12,11,10,13,14,15,14,13,16,17,18,17,16,14,12,10,8,6,5];
const prices: PricePoint[] = closes.map((c, i) => pp(i, c));
const rows = computeMarketStructure(prices, 2);
rows.forEach((r, i) => {
  if (r.label || r.bos || r.choch || r.breakout || r.breakdown) {
    console.log(i, closes[i], JSON.stringify(r));
  }
});

console.log("--- relative strength ---");
const bench = new Map<string, number>();
closes.forEach((_, i) => bench.set(day(i).toISOString().slice(0, 10), 100 + i)); // flat-ish rising benchmark
const rs = computeRelativeStrength(prices, bench);
console.log(rs.slice(0, 5));
console.log(rs[20]);
