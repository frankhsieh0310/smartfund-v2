// 2026-12-01（功能與數據完整度總盤點 第10項）: 同其他backfill workflow的loop模式，呼叫
// /api/cron/global-corporate-actions-sync 直到 scan_complete（跑過一輪全部7,292檔美股）。

import { sleep } from "workflow";
import { runCronStep } from "./ingestion-steps";

export type GlobalCorporateActionsSyncCycleInput = { batch?: number; gapSeconds?: number; maxSlices?: number };

export async function globalCorporateActionsSyncCycle(input: GlobalCorporateActionsSyncCycleInput = {}) {
  "use workflow";

  const batch = input.batch ?? 25;
  const gapMs = (input.gapSeconds ?? 15) * 1000;
  const maxSlices = input.maxSlices ?? 300;

  let done = false;
  let slices = 0;
  let lastBody: unknown = null;
  while (!done && slices < maxSlices) {
    const result = (await runCronStep(
      `global-corporate-actions-sync-${slices}`,
      `/api/cron/global-corporate-actions-sync?batch=${batch}`,
    )) as { body?: { scan_complete?: boolean } };
    lastBody = result;
    slices++;
    done = result?.body?.scan_complete === true;
    if (!done) await sleep(gapMs);
  }

  return { completedAt: new Date().toISOString(), slices, done, lastSlice: lastBody };
}
