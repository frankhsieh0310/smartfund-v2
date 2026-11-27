// 2026-11-27（使用者核正，部署失敗後修正）：第一次嘗試把15個海外市場技術指標排程各自掛一個
// vercel.json cron entry，結果99(原本)+15=114個，超過Vercel排程數上限100個，部署失敗、
// 正式環境沒有變動。改成單一輪轉排程後總數回到99個，但這個「上限100」的規則本身很容易被
// 之後任何一次新增排程又不小心踩到（下次可能只是加1、2個排程，沒有像這次一次加15個那麼
// 顯眼，更容易被忽略）——加這個測試，排程數一旦超過100就讓測試失敗，CI/測試執行時就能擋下來，
// 不用等部署失敗才發現。
//
// 2026-11-27（使用者第二次核正）：把15個市場併入輪轉清單時忘了把US也算進去——輪轉清單其實
// 是16個市場，但當時排程一天只開15次，必有1個市場每天輪不到。改成一天18次(≥16)之後，加這個
// 測試鎖住這個關係：以後輪轉清單增加市場（例如再加一個新海外市場），如果排程次數沒有跟著
// 增加，測試會失敗，不會又悄悄變成「有市場輪不到」卻沒人發現。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { GLOBAL_TECHNICAL_MARKETS } from "../lib/cron/stockTechnicalDaily.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const VERCEL_JSON_PATH = resolve(__dirname, "../vercel.json");
const VERCEL_CRON_LIMIT = 100;
const ROTATION_CRON_PATH = "/api/cron/stock-technical-daily-global";

/** Counts how many times a day a cron fires, from its minute/hour fields -- only handles plain
 * comma-separated lists (e.g. "0,11,22,33,44,55 6,7,8 * * 1-5"), which is what this route's
 * schedule uses; anything else (ranges, "*", step syntax) throws rather than silently
 * under/over-counting. */
function dailyFireCount(schedule: string): number {
  const [minute, hour] = schedule.trim().split(/\s+/);
  for (const field of [minute, hour]) {
    if (!/^\d+(,\d+)*$/.test(field)) {
      throw new Error(`排程欄位"${field}"不是純逗號列表，這個測試的次數計算不支援，請手動確認`);
    }
  }
  return minute.split(",").length * hour.split(",").length;
}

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

const rotationEntry = (vercelConfig.crons as { path: string; schedule: string }[] | undefined)
  ?.find((c) => c.path === ROTATION_CRON_PATH);
const marketCount = Object.keys(GLOBAL_TECHNICAL_MARKETS).length;

test(`${ROTATION_CRON_PATH} 每日執行次數必須≥輪轉清單的市場數(${marketCount})`, () => {
  assert.ok(rotationEntry, `vercel.json裡找不到${ROTATION_CRON_PATH}這個cron entry`);
  const fires = dailyFireCount(rotationEntry!.schedule);
  assert.ok(
    fires >= marketCount,
    `${ROTATION_CRON_PATH}目前排程"${rotationEntry!.schedule}"一天只開${fires}次，` +
      `但輪轉清單有${marketCount}個市場——一定會有市場每天輪不到，請調整排程次數或減少市場。`,
  );
});
