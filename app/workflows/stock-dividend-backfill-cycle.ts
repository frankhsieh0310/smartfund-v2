// 2026-12-01（功能與數據完整度總盤點 B6）: 比照 app/workflows/etf-distribution-backfill-cycle.ts
// 同一套Durable Workflow loop模式，呼叫 /api/cron/yahoo-stock-dividend-backfill。完全獨立的
// job_id/lease，不影響既有的ETF/Fund排程。

import { sleep } from "workflow";
import { runCronStep } from "./ingestion-steps";

export type StockDividendBackfillCycleInput = { batch?: number; gapSeconds?: number; maxSlices?: number };

export async function stockDividendBackfillCycle(input: StockDividendBackfillCycleInput = {}) {
  "use workflow";

  const batch = input.batch ?? 35;
  const gapMs = (input.gapSeconds ?? 20) * 1000;
  const maxSlices = input.maxSlices ?? 300;

  let done = false;
  let slices = 0;
  let lastBody: unknown = null;
  while (!done && slices < maxSlices) {
    const result = (await runCronStep(
      `stock-dividend-backfill-${slices}`,
      `/api/cron/yahoo-stock-dividend-backfill?batch=${batch}`,
    )) as { body?: { scan_complete?: boolean } };
    lastBody = result;
    slices++;
    done = result?.body?.scan_complete === true;
    if (!done) await sleep(gapMs);
  }

  return { completedAt: new Date().toISOString(), slices, done, lastSlice: lastBody };
}
