// 2026-12-01（功能與數據完整度總盤點 B6，使用者核准方向：個股股利改用Yahoo）: 個股股利資料
// 之前完全沒有專屬資料表（corporate_actions本身已停更3.5個月，且不是個股股利專用）。這支路由
// 比照既有正式環境運作中的 app/api/cron/yahoo-etf-distribution-backfill/route.ts 寫法——
// 同一個Yahoo chart events=div端點、同一套批次/預算/checkpoint模式，只是FK從etf_id換成
// stock_id，寫入新建的stock_distribution_events表（見同日期的DDL提案）。
// 執行前置條件：stock_distribution_events表必須已經透過SQL提案建好，否則這支路由會直接失敗。
import { isAuthorizedCron, unauthorizedCron } from "@/lib/cron/authorize";
import { prisma } from "@/lib/prisma";
import { beginRun, finishRun, readCheckpoint, writeCheckpoint } from "@/lib/cloud-ingestion/runContext";
import { fetchChartFull, sleep } from "@/lib/yahoo/productSession";

export const runtime = "nodejs";
export const maxDuration = 300;
export const dynamic = "force-dynamic";

const query = (sql: string, params: unknown[]) => prisma.$queryRawUnsafe(sql, ...params) as Promise<any[]>;
const TIME_BUDGET_MS = 150_000;
const JOB = "YAHOO_STOCK_DIVIDEND_BACKFILL";
const CHECKPOINT_KEY = "yahoo-stock-dividend-backfill";
const LOCK_WINDOW_MINUTES = 6;
const WIDE_WINDOW_SECONDS = 450 * 86_400; // ~15個月，跟ETF那支backfill用同一個窗口長度的理由一樣：抓到至少一次年配息的紀錄

async function countRemaining(): Promise<number> {
  return (
    await query(
      `SELECT count(*)::int n FROM stocks s
        WHERE s.is_active = true AND s.yahoo_symbol IS NOT NULL
          AND EXISTS (SELECT 1 FROM stock_history h WHERE h.stock_id = s.id LIMIT 1)
          AND NOT EXISTS (SELECT 1 FROM stock_distribution_events d WHERE d.stock_id = s.id LIMIT 1)`,
      [],
    )
  )[0]?.n ?? 0;
}

export async function GET(request: Request) {
  if (!isAuthorizedCron(request)) return unauthorizedCron();
  const url = new URL(request.url);
  const batch = Math.min(80, Math.max(10, Number(url.searchParams.get("batch")) || 50));
  const started = Date.now();

  const inFlight = await query(
    `SELECT job_id FROM production_scheduler_runs
      WHERE job_id = $1 AND status = 'IN_PROGRESS' AND started_at > NOW() - ($2 || ' minutes')::interval
      LIMIT 1`,
    [JOB, LOCK_WINDOW_MINUTES],
  );
  if (inFlight.length) return Response.json({ ok: true, task: "yahoo-stock-dividend-backfill", skipped: true, reason: "SKIP_LOCKED", scan_complete: false });

  const cpBefore = await readCheckpoint(CHECKPOINT_KEY);
  const runKey = `${JOB}:${started}`;
  const { runId, skipped } = await beginRun({
    jobName: JOB, provider: "YAHOO", runKey, universeCount: 0, batchSize: batch, checkpointBefore: cpBefore,
  });
  if (skipped) return Response.json({ ok: true, task: "yahoo-stock-dividend-backfill", skipped: true, reason: "DUPLICATE_RUN_KEY", scan_complete: false });

  try {
    const candidates = (await query(
      `SELECT s.id::text, s.ticker, s.yahoo_symbol
         FROM stocks s
        WHERE s.is_active = true AND s.yahoo_symbol IS NOT NULL
          AND EXISTS (SELECT 1 FROM stock_history h WHERE h.stock_id = s.id LIMIT 1)
          AND NOT EXISTS (SELECT 1 FROM stock_distribution_events d WHERE d.stock_id = s.id LIMIT 1)
        ORDER BY s.id
        LIMIT $1`,
      [batch],
    )) as Array<{ id: string; ticker: string; yahoo_symbol: string }>;

    let attempted = 0, ok = 0, failed = 0, eventsWritten = 0, noEvents = 0, lastId: string | null = null;
    outer: for (const s of candidates) {
      if (Date.now() - started > TIME_BUDGET_MS) break;
      attempted++;
      lastId = s.id;
      try {
        const period1 = Math.floor((Date.now() - WIDE_WINDOW_SECONDS * 1000) / 1000);
        const chart = await fetchChartFull(s.yahoo_symbol, { period1 });
        if (!chart) { failed++; continue; }
        if (!chart.dividends.length) { noEvents++; ok++; continue; }
        for (const d of chart.dividends) {
          if (Date.now() - started > TIME_BUDGET_MS) break outer;
          if (!(d.amount > 0) || !d.date) continue;
          const r = await query(
            `INSERT INTO stock_distribution_events
               (id, stock_id, ex_date, effective_date, amount, currency, source, source_record_id, verification_status, imported_at, created_at, updated_at)
             VALUES (gen_random_uuid(), $1, $2::date, $2::date, $3, $4, 'YAHOO_CHART', $5, 'SOURCE_PARSED', NOW(), NOW(), NOW())
             ON CONFLICT (stock_id, ex_date, source, source_record_id) DO NOTHING
             RETURNING 1`,
            [s.id, d.date, d.amount, chart.currency ?? "USD", `YAHOO:${s.yahoo_symbol}:${d.date}`],
          );
          eventsWritten += r.length;
        }
        ok++;
      } catch { failed++; }
      await sleep(400);
    }

    const remaining = await countRemaining();
    const scanComplete = remaining === 0;

    const cpAfter = {
      lastSymbol: lastId ?? cpBefore?.lastSymbol ?? null,
      processed: (cpBefore?.processed ?? 0) + attempted,
      succeeded: (cpBefore?.succeeded ?? 0) + ok,
      failed: (cpBefore?.failed ?? 0) + failed,
    };
    await writeCheckpoint(JOB, CHECKPOINT_KEY, runId, cpAfter);

    const details = {
      trigger: "CLOUD_SCHEDULED", attempted, succeeded: ok, failed, no_events: noEvents, events_written: eventsWritten,
      remaining, scan_complete: scanComplete, wrapped: scanComplete,
      checkpoint_before: cpBefore, checkpoint_after: cpAfter, runtime_ms: Date.now() - started,
    };
    await finishRun(runId, JOB, "YAHOO", started, {
      status: attempted > 0 && ok === 0 ? "PARTIAL" : "COMPLETED",
      attempted, completed: ok, inserted: eventsWritten, updated: 0, failed, retryableFailures: failed,
      checkpointAfter: { ...cpAfter, updatedAt: new Date().toISOString() }, details,
    });
    return Response.json({ ok: true, task: "yahoo-stock-dividend-backfill", ...details });
  } catch (e) {
    await finishRun(runId, JOB, "YAHOO", started, {
      status: "FAILED", attempted: 0, completed: 0, inserted: 0, updated: 0, failed: 1, retryableFailures: 1,
      checkpointAfter: cpBefore, error: (e as Error).message,
    });
    return Response.json({ ok: false, task: "yahoo-stock-dividend-backfill", error: (e as Error).message, scan_complete: false }, { status: 500 });
  }
}
