// 2026-12-01（功能與數據完整度總盤點，技術決定第1項）: 同其他backfill workflow的loop模式，
// 呼叫 /api/cron/production-macro-daily 直到 scan_complete。195個series（含5檔FRED公債殖利率）
// 一般一兩次呼叫內就能掃完，maxSlices留寬裕只是防止異常情況下無限loop。

import { sleep } from "workflow";
import { runCronStep } from "./ingestion-steps";

export type ProductionMacroDailyCycleInput = { gapSeconds?: number; maxSlices?: number };

export async function productionMacroDailyCycle(input: ProductionMacroDailyCycleInput = {}) {
  "use workflow";

  const gapMs = (input.gapSeconds ?? 15) * 1000;
  const maxSlices = input.maxSlices ?? 20;

  let done = false;
  let slices = 0;
  let lastBody: unknown = null;
  while (!done && slices < maxSlices) {
    const result = (await runCronStep(
      `production-macro-daily-${slices}`,
      `/api/cron/production-macro-daily`,
    )) as { body?: { scan_complete?: boolean } };
    lastBody = result;
    slices++;
    done = result?.body?.scan_complete === true;
    if (!done) await sleep(gapMs);
  }

  return { completedAt: new Date().toISOString(), slices, done, lastSlice: lastBody };
}
