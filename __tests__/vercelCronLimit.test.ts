// 2026-11-27（使用者核正，部署失敗後修正）：第一次嘗試把15個海外市場技術指標排程各自掛一個
// vercel.json cron entry，結果99(原本)+15=114個，超過Vercel排程數上限100個，部署失敗、
// 正式環境沒有變動。改成單一輪轉排程後總數回到99個，但這個「上限100」的規則本身很容易被
// 之後任何一次新增排程又不小心踩到（下次可能只是加1、2個排程，沒有像這次一次加15個那麼
// 顯眼，更容易被忽略）——加這個測試，排程數一旦超過100就讓測試失敗，CI/測試執行時就能擋下來，
// 不用等部署失敗才發現。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const VERCEL_JSON_PATH = resolve(__dirname, "../vercel.json");
const VERCEL_CRON_LIMIT = 100;

function test(name: string, fn: () => void) {
  try {
    fn();
    console.log(`PASS: ${name}`);
  } catch (e) {
    console.log(`FAIL: ${name} — ${(e as Error).message}`);
    process.exitCode = 1;
  }
}

const vercelConfig = JSON.parse(readFileSync(VERCEL_JSON_PATH, "utf8")) as { crons?: unknown[] };
const cronCount = vercelConfig.crons?.length ?? 0;

test(`vercel.json crons 總數(${cronCount})不得超過網站主機上限(${VERCEL_CRON_LIMIT})`, () => {
  assert.ok(
    cronCount <= VERCEL_CRON_LIMIT,
    `vercel.json目前有${cronCount}個cron排程，超過上限${VERCEL_CRON_LIMIT}個——部署會被網站主機拒絕。` +
      `請合併/移除部分排程，不要只是改這個測試的門檻。`,
  );
});

test(`vercel.json crons 總數(${cronCount})至少保留1個空位（不得等於上限）`, () => {
  assert.ok(
    cronCount < VERCEL_CRON_LIMIT,
    `vercel.json目前有${cronCount}個cron排程，剛好等於上限${VERCEL_CRON_LIMIT}個，沒有保留` +
      `任何空位——下次任何一次新增排程都會立刻超過上限導致部署失敗。`,
  );
});
