// 2026-11-27（使用者核准，上架前必修：中國A股+14個海外市場技術指標停更回補）。
//
// 這不是run-production-stock-technical.ts那種「從零開始」的backfill（那支抓stock_technical
// 完全沒有任何紀錄的股票）——這裡要補的是「已經有紀錄，但落後最新stock_history」的股票，跟
// app/api/cron/stock-technical-daily-global/route.ts那支每日cron用的是同一套邏輯
// （lib/cron/stockTechnicalDaily.ts的findStaleGlobalStocks/refreshStockTechnical），只是
// 那支cron受限於Vercel單次invocation的時間預算（250秒），對中國A股這種7千多檔、每檔都要補
// 好幾個月資料的規模，光靠每天一次的cron要追上可能要好幾週。這支腳本可以手動多次執行、不受
// Vercel時間限制，加速把落差補完，之後交給每日cron維持。
//
// 分批＋可中斷續跑：
//   - 每個市場自己的cursor存在production_scheduler_checkpoints（checkpoint_key=
//     backfill-global-technical:<MARKET>），中斷後重新執行會從上次停的ticker之後接續，
//     不會重算已經補過的股票。
//   - 每批（BATCH_SIZE檔）之間固定等待，不是不間斷連續打DB——跟使用者要求的「不要一次把
//     資料庫壓垮」一致。
//   - --max-batches限制這次執行最多跑幾批就停（預設20批=最多2,000檔），不是無限跑到天荒
//     地老——想繼續就再執行一次，會自動接續cursor。
//
// 使用方式：
//   node --experimental-strip-types scripts/data/technical/backfill-global-technical-lag.ts
//     [--market=CN]（省略=依序跑GLOBAL_TECHNICAL_MARKETS全部15個市場）
//     [--max-batches=20]（預設20）
//     [--batch-size=100]（預設100，跟每日cron一致）
//     [--delay-ms=2000]（每批之間等待多久，預設2秒）
//     [--dry-run]（只統計落後數量跟試算，不寫入stock_technical）
//     [--write]（真的寫入——沒有這個flag一律當dry-run，避免手滑直接寫正式資料庫）
import { PrismaClient } from "@prisma/client";
import { findStaleGlobalStocks, refreshStockTechnical, GLOBAL_TECHNICAL_MARKETS } from "../../../lib/cron/stockTechnicalDaily.ts";

const prisma = new PrismaClient({ datasources: { db: { url: process.env.DIRECT_URL ?? process.env.DATABASE_URL } } });

function argValue(flag: string): string | undefined {
  return process.argv.find((v) => v.startsWith(`--${flag}=`))?.slice(flag.length + 3);
}
const ONLY_MARKET = argValue("market")?.trim().toUpperCase();
const MAX_BATCHES = Number.parseInt(argValue("max-batches") ?? "20", 10);
const BATCH_SIZE = Number.parseInt(argValue("batch-size") ?? "100", 10);
const DELAY_MS = Number.parseInt(argValue("delay-ms") ?? "2000", 10);
const WRITE_ENABLED = process.argv.includes("--write");
if (ONLY_MARKET && !GLOBAL_TECHNICAL_MARKETS[ONLY_MARKET]) {
  throw new Error(`UNKNOWN_MARKET:${ONLY_MARKET} -- supported: ${Object.keys(GLOBAL_TECHNICAL_MARKETS).join(",")}`);
}
if (!Number.isSafeInteger(MAX_BATCHES) || MAX_BATCHES < 1) throw new Error("INVALID_MAX_BATCHES");
if (!Number.isSafeInteger(BATCH_SIZE) || BATCH_SIZE < 1 || BATCH_SIZE > 500) throw new Error("INVALID_BATCH_SIZE");

async function readCursor(market: string): Promise<string | null> {
  const rows = await prisma.$queryRawUnsafe<{ last_symbol: string | null }[]>(
    `SELECT last_symbol FROM production_scheduler_checkpoints WHERE checkpoint_key = $1 LIMIT 1`,
    `backfill-global-technical:${market}`,
  );
  return rows[0]?.last_symbol ?? null;
}
async function writeCursor(market: string, lastSymbol: string | null, processed: number): Promise<void> {
  await prisma.$executeRawUnsafe(
    `INSERT INTO production_scheduler_checkpoints (checkpoint_key, job_id, run_id, last_symbol, processed, succeeded, failed, started_at, updated_at, run_type)
     VALUES ($1, $2, $3, $4, $5, 0, 0, now(), now(), 'ROLLING')
     ON CONFLICT (checkpoint_key) DO UPDATE SET last_symbol = EXCLUDED.last_symbol, processed = production_scheduler_checkpoints.processed + EXCLUDED.processed, updated_at = now()`,
    `backfill-global-technical:${market}`, `BACKFILL_GLOBAL_TECHNICAL_${market}`, "manual-backfill", lastSymbol, processed,
  );
}

async function runMarket(market: string): Promise<void> {
  console.log(`\n=== ${market} === writeEnabled=${WRITE_ENABLED}`);
  let cursor = await readCursor(market);
  console.log(`starting cursor: ${cursor ?? "(beginning)"}`);
  let batches = 0, totalChecked = 0, totalWritten = 0;
  const failed: { ticker: string; reason: string }[] = [];
  while (batches < MAX_BATCHES) {
    const stale = await findStaleGlobalStocks(market, BATCH_SIZE, cursor);
    if (stale.length === 0) {
      console.log(`${market}: reached end of backlog (no more stale stocks after ${cursor ?? "start"}).`);
      await writeCursor(market, null, 0); // 這個市場已經追上，cursor清空，讓下次重新從頭掃（確認沒有新的落後）。
      return;
    }
    for (const s of stale) {
      totalChecked++;
      try {
        const r = await refreshStockTechnical(s.id, s.latestTechnicalDate, WRITE_ENABLED);
        totalWritten += r.rowsWritten;
      } catch (e) {
        failed.push({ ticker: s.ticker, reason: (e as Error).message });
      }
    }
    cursor = stale[stale.length - 1].ticker;
    await writeCursor(market, cursor, stale.length);
    batches++;
    console.log(`${market} batch ${batches}/${MAX_BATCHES}: checked=${stale.length} cursor=${cursor} totalWritten=${totalWritten} failed=${failed.length}`);
    if (batches < MAX_BATCHES) await new Promise((r) => setTimeout(r, DELAY_MS));
  }
  console.log(`${market}: hit --max-batches=${MAX_BATCHES} for this run, checked=${totalChecked}, written=${totalWritten}, failed=${failed.length}. Run again to continue from cursor=${cursor}.`);
  if (failed.length > 0) console.log(`${market} failures (first 10):`, failed.slice(0, 10));
}

async function main(): Promise<void> {
  const markets = ONLY_MARKET ? [ONLY_MARKET] : Object.keys(GLOBAL_TECHNICAL_MARKETS);
  console.log(`Backfilling stock_technical for: ${markets.join(", ")} (write=${WRITE_ENABLED ? "ON" : "DRY-RUN"})`);
  for (const market of markets) {
    await runMarket(market);
  }
}

main()
  .catch((e: unknown) => { console.error(e); process.exitCode = 1; })
  .finally(async () => prisma.$disconnect());
