import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { PrismaClient } from "@prisma/client";
import { productionProviderRegistry } from "../../../lib/data-platform/providers/ProviderRegistry.ts";
import { writeMacroRuntimeStatus } from "../../../lib/data-platform/runtime/writeMacroRuntimeStatus.ts";
import {
  acquireLifecycleLock, completeLifecycleRun, createLifecycleRun, createSummary, failLifecycleRun,
  heartbeatLifecycleLock, loadLifecycleResumeCheckpoint, persistLifecycleCheckpoint, releaseLifecycleLock,
} from "../production/run-lifecycle.ts";

type Series = { id: string; provider: string; seriesId: string; latestDate: Date | null };
const prisma = new PrismaClient();
const JOB_ID = "macro-production-daily";
const CONCURRENCY = 1;
const CHECKPOINT_EVERY = 25;
const force = process.argv.includes("--force");
const providerArgument = process.argv.find((argument) => argument.startsWith("--providers="));
const selectedProviders = providerArgument ? new Set(providerArgument.slice("--providers=".length).split(",").filter(Boolean)) : null;

async function configuredProviders(): Promise<string[]> {
  const config = JSON.parse(await readFile(join(process.cwd(), "config", "asset-provider-registry.json"), "utf8")) as { assets: { MACRO?: { providerAdapters?: string[] } } };
  return config.assets.MACRO?.providerAdapters ?? [];
}

function noNewData(error: unknown): boolean {
  return /(?:FRED|ECB|IMF|OECD|WORLD_BANK)_NO_DATA/.test(error instanceof Error ? error.message : String(error));
}

// 2026-12-12（第十三輪，VERIFIED根因）：production_scheduler_failures實際VERIFIED有121/142筆
// (85%) 已重試5次以上仍失敗，其中90筆是IMF_HTTP_403——這個函式原本只認字面
// "API_KEY_REQUIRED"/"BLOCKED_AUTH"兩種訊息，HTTP 403本身沒被歸類成blockedAuth，所以每天
// 照樣重新attempt這90筆（IMF DataMapper API目前對我方請求一律回403，連續多天attempts
// 8~16次從未成功過，是持續性被拒絕，不是暫時性429那種可重試情況）。403代表伺服器明確拒絕
// 這個請求的身分/權限，跟401語意一致，都歸類成blockedAuth不再每天重試；400(ECB那7筆)維持
// 不在這裡攔——400代表我方請求本身格式有誤（序列key寫錯），這是需要修正設定檔的問題，
// 不是「永久不可用」，不該悄悄跳過。
function blockedAuth(error: unknown): boolean {
  return /(?:API_KEY_REQUIRED|BLOCKED_AUTH|_HTTP_401|_HTTP_403)/.test(error instanceof Error ? error.message : String(error));
}

function day(value: Date | null | undefined): string | null { return value ? value.toISOString().slice(0, 10) : null; }
function isCurrent(databaseLatest: Date | null, providerLatest: Date | null): boolean {
  return Boolean(providerLatest && databaseLatest && day(databaseLatest)! >= day(providerLatest)!);
}

function newYorkDay(value = new Date()): string {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(value);
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

async function completedToday(): Promise<boolean> {
  const rows = await prisma.$queryRawUnsafe<{ started_at: Date }[]>("SELECT started_at FROM production_scheduler_runs WHERE job_id = $1 AND run_type = 'PRIMARY' AND status = 'COMPLETED' ORDER BY started_at DESC LIMIT 1", JOB_ID);
  return Boolean(rows[0] && newYorkDay(rows[0].started_at) === newYorkDay());
}

async function failure(series: Series, error: unknown): Promise<void> {
  const message = error instanceof Error ? error.message : String(error);
  await prisma.$executeRawUnsafe("INSERT INTO production_scheduler_failures (job_id, stock_id, symbol, attempts, last_error, error_type, last_attempted_at, next_retry_at, classification, resolved, resolution_reason) VALUES ($1, $2, $3, 1, $4, 'MACRO_PROVIDER_ERROR', NOW(), NOW() + INTERVAL '15 minutes', 'RETRYABLE_FAILURE', FALSE, NULL) ON CONFLICT (job_id, stock_id) DO UPDATE SET attempts = production_scheduler_failures.attempts + 1, last_error = EXCLUDED.last_error, last_attempted_at = NOW(), next_retry_at = EXCLUDED.next_retry_at, resolved = FALSE", JOB_ID, series.id, `${series.provider}:${series.seriesId}`, message);
}

// 2026-12-01（功能與數據完整度總盤點，技術決定第1項：把這組排程搬出已停擺的Railway服務，
// 改進Vercel cron體系）: main()原本是不設時間上限、一次跑完全部155個series的本機/Railway長
// 跑程式。Vercel serverless function有maxDuration限制，所以新增一個可選的 deadlineMs，讓
// Vercel route那邊可以傳入預算，跑到時間到就提前break（既有的checkpoint/resume機制本來就
// 支援從中斷點接續，不需要新邏輯），回傳是否整批掃完。本機/手動呼叫 main() 不傳 deadlineMs，
// 行為跟原本完全一樣（deadline=Infinity，不會提前中斷）。
async function runMacroDailyOnce(opts: { owner: string; deadlineMs?: number } ): Promise<{ status: string; scanComplete: boolean } | { status: "SKIPPED_COMPLETED" | "SKIPPED_LOCKED" }> {
  const { owner, deadlineMs = Infinity } = opts;
  if (!force && await completedToday()) { return { status: "SKIPPED_COMPLETED" }; }
  if (!await acquireLifecycleLock(prisma, JOB_ID, owner)) { return { status: "SKIPPED_LOCKED" }; }
  let runId = "";
  const startedAt = Date.now();
  try {
    const adapterIds = new Set(await configuredProviders());
    const unfiltered = await prisma.$queryRawUnsafe<Series[]>("SELECT s.id, s.provider, s.series_id AS \"seriesId\", MAX(v.date) AS \"latestDate\" FROM economic_series s LEFT JOIN economic_values v ON v.series_id = s.id WHERE s.enabled = TRUE GROUP BY s.id, s.provider, s.series_id ORDER BY s.provider, s.series_id");
    const all = selectedProviders ? unfiltered.filter((series) => selectedProviders.has(series.provider)) : unfiltered;
    const available = all.filter((series) => adapterIds.has(series.provider) && (() => { try { productionProviderRegistry.get(series.provider); return true; } catch { return false; } })());
    const pending = all.filter((series) => !available.includes(series));
    runId = await createLifecycleRun(prisma, JOB_ID, "MACRO", "PRIMARY");
    const summary = createSummary();
    const resume = await loadLifecycleResumeCheckpoint(prisma, JOB_ID);
    const resumeIndex = resume?.last_symbol ? available.findIndex((series) => `${series.provider}:${series.seriesId}` === resume.last_symbol) : -1;
    if (resume?.last_symbol && resumeIndex < 0) throw new Error(`RESUME_SYMBOL_NOT_IN_UNIVERSE:${resume.last_symbol}`);
    if (resume) Object.assign(summary, resume.details ?? { attempted: resume.processed, completed: resume.succeeded, failed: resume.failed });
    const selected = resume ? available.slice(resumeIndex + 1) : available;
    let budgetStopped = false;
    for (let offset = 0; offset < selected.length; offset += CONCURRENCY) {
      if (Date.now() - startedAt > deadlineMs) { budgetStopped = true; break; }
      const batch = selected.slice(offset, offset + CONCURRENCY);
      const current = batch[0];
      await writeMacroRuntimeStatus({CURRENT_PHASE:"CONTINUOUS_MAX_DEPTH_AND_RELEASE",CURRENT_LAYER:"Latest",CURRENT_TASK:"Incremental",CURRENT_SERIES:current.seriesId,CURRENT_SOURCE:current.provider,PROCESSED:summary.attempted,TOTAL:available.length,COVERAGE:`${summary.completed}/${available.length} adapter-enabled series processed`,RUN_STATE:"RUNNING",PROCESS_ID:process.pid,CHECKPOINT:`${current.provider}:${current.seriesId}`,NEXT:"Fetch only changed/new eligible periods",LATEST_RELEASE_STATUS:"CHECKING_PROVIDER_ELIGIBILITY",VINTAGE_STATUS:"SOURCE_DEPENDENT",CONTINUING:"YES"});
      const outcomes = await Promise.all(batch.map(async (series) => {
        try {
          const adapter = productionProviderRegistry.get(series.provider);
          const request = { assetClass: "MACRO" as const, instrument: { id: series.id, symbol: series.seriesId, latestDate: series.latestDate } };
          const providerLatest = await adapter.latestAvailableDate(request);
          if (isCurrent(series.latestDate, providerLatest)) {
            await prisma.$executeRawUnsafe("DELETE FROM production_scheduler_failures WHERE job_id = $1 AND stock_id = $2", JOB_ID, series.id);
            return { attempted: 1, completed: 1, noUpdate: 1, upToProviderLatest: 1 };
          }
          const points = await adapter.fetchLatest(request);
          let inserted = 0; let updated = 0;
          for (const point of points.filter((point) => point.value !== null && point.value !== undefined && (!series.latestDate || point.date > series.latestDate))) {
            const existing = await prisma.economicValue.findUnique({ where: { seriesId_date: { seriesId: series.id, date: point.date } }, select: { id: true } });
            await prisma.economicValue.upsert({ where: { seriesId_date: { seriesId: series.id, date: point.date } }, create: { seriesId: series.id, date: point.date, value: point.value!, sourceUrl: adapter.source().provider, sourceVersion: adapter.source().method, importedAt: new Date() }, update: { value: point.value!, sourceUrl: adapter.source().provider, sourceVersion: adapter.source().method, importedAt: new Date() } });
            if (existing) updated++; else inserted++;
          }
          await prisma.$executeRawUnsafe("DELETE FROM production_scheduler_failures WHERE job_id = $1 AND stock_id = $2", JOB_ID, series.id);
          const lastPointDay = points.at(-1)?.date ? day(points.at(-1)!.date) : null;
          const providerLatestDay = providerLatest ? day(providerLatest) : null;
          return { attempted: 1, completed: 1, inserted, updated, success: inserted + updated ? 1 : 0, noUpdate: inserted + updated ? 0 : 1, upToProviderLatest: lastPointDay !== null && providerLatestDay !== null && lastPointDay >= providerLatestDay ? 1 : 0 };
        } catch (error) {
          if (noNewData(error)) return { attempted: 1, completed: 1, noUpdate: 1 };
          if (blockedAuth(error)) {
            await prisma.$executeRawUnsafe("DELETE FROM production_scheduler_failures WHERE job_id = $1 AND stock_id = $2", JOB_ID, series.id);
            return { attempted: 1, completed: 1, noUpdate: 1, permanentUnavailable: 1 };
          }
          await failure(series, error); return { attempted: 1, failed: 1, retryableFailure: 1 };
        }
      }));
      outcomes.forEach((outcome) => Object.entries(outcome).forEach(([key, value]) => { (summary as Record<string, number>)[key] = ((summary as Record<string, number>)[key] ?? 0) + (value ?? 0); }));
      if (summary.attempted % CHECKPOINT_EVERY === 0 || offset + batch.length === selected.length) { const last=batch.at(-1)!;await persistLifecycleCheckpoint(prisma, runId, summary, `${last.provider}:${last.seriesId}`); await heartbeatLifecycleLock(prisma, JOB_ID, owner);await writeMacroRuntimeStatus({CURRENT_PHASE:"CONTINUOUS_MAX_DEPTH_AND_RELEASE",CURRENT_LAYER:"Latest",CURRENT_TASK:"Incremental",CURRENT_SERIES:last.seriesId,CURRENT_SOURCE:last.provider,PROCESSED:summary.attempted,TOTAL:available.length,COVERAGE:`${summary.completed}/${available.length} adapter-enabled series processed; ${pending.length} provider constrained`,RUN_STATE:"RUNNING",PROCESS_ID:process.pid,LAST_PROGRESS:`Series ${summary.completed}/${available.length} processed; observations +${summary.inserted}; revised/upserted ${summary.updated}; current ${summary.upToProviderLatest}`,CHECKPOINT:`${last.provider}:${last.seriesId}`,NEXT:"Continue next bounded series batch",LATEST_RELEASE_STATUS:"INCREMENTAL_BATCH_COMPLETE",VINTAGE_STATUS:"SOURCE_DEPENDENT",CONTINUING:"YES",progressChanged:true}); }
    }
    if (budgetStopped) {
      // 時間預算到了但還沒掃完全部series——不呼叫completeLifecycleRun（run留在IN_PROGRESS），
      // 讓下一次呼叫的loadLifecycleResumeCheckpoint()自然從剛剛持久化的checkpoint接續，不需要
      // 新的續跑邏輯。這裡只回傳現況，不算失敗也不算完成。
      return { status: "BUDGET_STOPPED", scanComplete: false };
    }
    const validation = { status: summary.attempted === available.length && summary.attempted === summary.completed + summary.failed ? "PASS" : "FAIL", universe: all.length, adapterUniverse: available.length, providerPending: pending.map((series) => ({ provider: series.provider, seriesId: series.seriesId })), freshness: { policy: "PROVIDER_LATEST_AVAILABLE", upToProviderLatest: summary.upToProviderLatest }, source: "OFFICIAL_PROVIDER_ADAPTERS", summaryType: "DAILY_SUMMARY" };
    await completeLifecycleRun(prisma, runId, summary, null, validation);
    return { status: validation.status, scanComplete: true };
  } catch (error) { if (runId) await failLifecycleRun(prisma, runId, error); throw error; }
  finally { await releaseLifecycleLock(prisma, JOB_ID, owner); }
}

async function main(): Promise<void> {
  const owner = `macro-daily:${process.env.RAILWAY_DEPLOYMENT_ID ?? process.pid}`;
  const result = await runMacroDailyOnce({ owner });
  console.log(JSON.stringify({ jobId: JOB_ID, ...result }, null, 2));
}

export { runMacroDailyOnce, JOB_ID };

if (process.argv[1] && process.argv[1].endsWith("run-production-macro-daily.ts")) {
  main().catch((error: unknown) => { console.error(error); process.exitCode = 1; }).finally(async () => prisma.$disconnect());
}
