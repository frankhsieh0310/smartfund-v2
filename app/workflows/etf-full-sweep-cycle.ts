// Vercel Durable Workflow — cloud-only autonomous resume for the Yahoo ETF full sweep.
//
// Orchestration only: each iteration calls the already-deployed bounded /api/cron/yahoo-etf-full-sweep
// endpoint as a step, then sleep()s, then calls it again — reading the SAME checkpoint
// ('yahoo-etf-full-sweep') the endpoint owns. No ingestion logic lives here. A workflow replay never
// restarts the universe sweep: the endpoint's own DB checkpoint + concurrency lock make every step
// idempotent and resumable exactly where it left off, whether that's a fresh start, a step retry, or a
// brand new workflow run kicked off by the daily safety-net cron below.
//
// 2026-12-10 更正（第九輪，使用者第三輪原始核准的設計）：全量掃描（history+enrich）的設計
// cadence 是「每週一、四各一次」（vercel.json: 0 3 * * 1,4），不是 daily——之前這段註解寫
// "daily" 是誤記。每日跟上（當日股價/缺口）是另一套機制（etf-history-gap-backfill 每 30 分、
// etf-returns-sync 每 10 分），跟這支全量掃描是分開的兩層設計，不是這個 workflow 自己要跑 daily。
//
// Started by the Mon/Thu bootstrap cron (or a manual bootstrap call) and self-paces via sleep()
// until the checkpoint wraps a full lap. app/api/workflows/bootstrap/route.ts also gates a new
// start with hasRecentEtfFullSweepActivity() (skip if any run started within the last 24h) so a
// workflow that's still mid-lap, or just wrapped, is never restarted before the next real Mon/Thu
// window — see that function's own comment for the root-cause history of the daily-restart bug.

import { sleep } from "workflow";
import { runCronStep } from "./ingestion-steps";

export type EtfFullSweepCycleInput = {
  batch?: number;
  gapSeconds?: number;
  maxSlices?: number; // safety cap so one workflow run stays well under Vercel Workflow event limits
};

export async function etfFullSweepCycle(input: EtfFullSweepCycleInput = {}) {
  "use workflow";

  const batch = input.batch ?? 75;
  const gapMs = (input.gapSeconds ?? 30) * 1000;
  const maxSlices = input.maxSlices ?? 400; // 400 * 75 = 30,000 ETFs of headroom, well past the ~16.8k universe

  let wrapped = false;
  let slices = 0;
  let lastBody: unknown = null;

  while (!wrapped && slices < maxSlices) {
    const result = (await runCronStep(
      `etf-full-sweep-${slices}`,
      `/api/cron/yahoo-etf-full-sweep?batch=${batch}`,
    )) as { body?: { wrapped?: boolean; skipped?: boolean; reason?: string } };
    lastBody = result;
    slices++;
    wrapped = !!result?.body?.wrapped;
    if (!wrapped) await sleep(gapMs);
  }

  return { completedAt: new Date().toISOString(), slices, wrapped, lastSlice: lastBody };
}
