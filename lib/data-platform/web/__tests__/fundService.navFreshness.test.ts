import assert from "node:assert/strict";
import { isFundNavFreshForListing, RECENT_NAV_CUTOFF_DAYS } from "../fundService.ts";

function test(name: string, fn: () => void) {
  try { fn(); console.log(`PASS: ${name}`); } catch (e) { console.log(`FAIL: ${name} — ${(e as Error).message}`); process.exitCode = 1; }
}

const NOW = new Date("2026-12-10T00:00:00Z");
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000);

test("RECENT_NAV_CUTOFF_DAYS is 90 (第九輪使用者核准定案)", () => {
  assert.equal(RECENT_NAV_CUTOFF_DAYS, 90);
});

test("never had a NAV (null latestNavDate) -> hidden from listing", () => {
  assert.equal(isFundNavFreshForListing(null, NOW), false);
});

test("NAV today -> shown", () => {
  assert.equal(isFundNavFreshForListing(daysAgo(0), NOW), true);
});

test("NAV exactly 90 days ago -> still shown (boundary is inclusive)", () => {
  assert.equal(isFundNavFreshForListing(daysAgo(90), NOW), true);
});

test("NAV 91 days ago -> hidden", () => {
  assert.equal(isFundNavFreshForListing(daysAgo(91), NOW), false);
});

test("monthly/annual-distribution funds are judged purely on NAV recency, not distribution frequency: a NAV from 9 days ago still passes even though the fund only publishes 9 NAV points in 90 days", () => {
  assert.equal(isFundNavFreshForListing(daysAgo(9), NOW), true);
});

test("a stale fund from the 2026-12-10 round-9 sample (last NAV 2026-07-20, well over 90 days before 2026-12-10) is hidden", () => {
  assert.equal(isFundNavFreshForListing(new Date("2026-07-20T00:00:00Z"), NOW), false);
});
