// 2026-12-18（第十八輪項目四之3）：SEC N-PORT 持股每季更新。只處理「目前已經有 SEC_NPORT_P
// 來源持股」的ETF（第十七、十八輪已建立的那批），檢查SEC是否已有更新的季報，比對差異；
// write gate 預設關閉（SEC_NPORT_SYNC_WRITE，見 lib/cron/secNportWriteGate.ts），部署後只會
// 掃描比對、不寫入，需使用者核准後才開啟真正覆寫。本路由刻意不加進 vercel.json 排程清單，
// 要本機或手動觸發驗證、使用者核准後才排程。
import { isAuthorizedCron, unauthorizedCron } from "@/lib/cron/authorize";
import { beginRun, finishRun } from "@/lib/cloud-ingestion/runContext";
import { prisma } from "@/lib/prisma";
import { checkOneEtf, syncOneEtf, sleep, SEC_REQUEST_DELAY_MS, SecHttpError } from "@/lib/cron/secNportQuarterlySync";
import { isSecNportSyncWriteEnabled } from "@/lib/cron/secNportWriteGate";

export const runtime = "nodejs";
export const maxDuration = 280;
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  if (!isAuthorizedCron(request)) return unauthorizedCron();
  const started = Date.now();
  const JOB = "SEC_NPORT_QUARTERLY_SYNC";
  const runKey = `sec-nport-quarterly-sync:${new Date().toISOString().slice(0, 7)}`;
  const { runId, skipped } = await beginRun({ jobName: JOB, provider: "SEC_EDGAR", runKey, universeCount: 0, batchSize: 0, checkpointBefore: null });
  if (skipped) return Response.json({ ok: true, task: "sec-nport-quarterly-sync", skipped: true });

  const writeEnabled = isSecNportSyncWriteEnabled();
  const url = new URL(request.url);
  const onlyTickers = url.searchParams.get("tickers")?.split(",").filter(Boolean) ?? null;
  const previewOnly = url.searchParams.get("preview") === "1";

  const etfs = await prisma.$queryRawUnsafe<{ id: string; code: string }[]>(
    `SELECT DISTINCT e.id, e.code FROM etfs e JOIN holdings h ON h.etf_id = e.id WHERE h.source = 'SEC_NPORT_P' ${onlyTickers ? "AND e.code = ANY($1::text[])" : ""} ORDER BY e.code`,
    ...(onlyTickers ? [onlyTickers] : []),
  );

  const results: Array<{ ticker: string } & Record<string, unknown>> = [];
  const failed: { ticker: string; reason: string }[] = [];
  const TIME_BUDGET_MS = 250_000;
  for (const etf of etfs) {
    if (Date.now() - started > TIME_BUDGET_MS) break;
    await sleep(SEC_REQUEST_DELAY_MS);
    try {
      const result = previewOnly ? await checkOneEtf(etf.id, etf.code) : await syncOneEtf(etf.id, etf.code, writeEnabled);
      results.push({ ...result, ticker: etf.code });
    } catch (e) {
      if (e instanceof SecHttpError) {
        failed.push({ ticker: etf.code, reason: e.message });
        break; // 遇429/403/5xx立即停止，不繞過，不重試
      }
      failed.push({ ticker: etf.code, reason: (e as Error).message });
    }
  }

  await finishRun(runId, JOB, "SEC_EDGAR", started, {
    status: failed.length ? "PARTIAL" : "COMPLETED",
    attempted: results.length + failed.length, completed: results.length, inserted: 0, updated: 0,
    failed: failed.length, retryableFailures: failed.length, checkpointAfter: null,
    error: failed.length ? failed.map((f) => `${f.ticker}:${f.reason}`).join("; ") : undefined,
  });

  return Response.json({ ok: true, task: "sec-nport-quarterly-sync", writeEnabled, previewOnly, checked: results.length, failed, results });
}
