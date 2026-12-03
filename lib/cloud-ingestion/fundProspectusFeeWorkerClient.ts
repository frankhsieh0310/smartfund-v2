// 呼叫端：把單筆PDF解析丟進獨立worker執行緒，逾時用worker.terminate()強制砍掉（見
// fundProspectusFeeWorker.mjs內的根因說明，包含為什麼worker是純JS、不是從fundProspectusFee.ts
// 直接匯入）。worker本身異常結束（例如被OOM-kill）也視為失敗，不會卡住呼叫端——exit事件在沒
// 收到訊息前先到的話，同樣reject。
//
// worker檔案路徑用process.cwd()算絕對路徑，不是new URL(import.meta.url)：Turbopack對
// server route裡的`new Worker(new URL("./x.ts", import.meta.url))`不支援（實測建置直接報
// "Module not found"），改成讓next.config.ts的outputFileTracingIncludes把
// fundProspectusFeeWorker.mjs整份原始檔案照抄進這支route的function bundle、執行時用
// process.cwd()（Vercel函式的部署根目錄，等同repo根目錄）拼出同一個相對路徑的絕對路徑。
import { Worker } from "node:worker_threads";
import path from "node:path";
import type { ProspectusFeeResult } from "./fundProspectusFee";

type WorkerMessage = { ok: true; result: ProspectusFeeResult } | { ok: false; error: string };

const WORKER_PATH = path.join(process.cwd(), "lib/cloud-ingestion/fundProspectusFeeWorker.mjs");

export async function extractNomuraProspectusFeeInWorker(
  filename: string,
  fundNameForLog: string,
  timeoutMs = 60_000,
): Promise<ProspectusFeeResult> {
  return new Promise<ProspectusFeeResult>((resolve, reject) => {
    const worker = new Worker(WORKER_PATH, { workerData: { filename, fundNameForLog } });
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      worker.removeAllListeners();
      worker.terminate().catch(() => {});
      fn();
    };
    const timer = setTimeout(() => {
      finish(() => reject(new Error(`FUND_ITEM_WORKER_TIMEOUT:${fundNameForLog}`)));
    }, timeoutMs);
    worker.once("message", (msg: WorkerMessage) => {
      finish(() => (msg.ok ? resolve(msg.result) : reject(new Error(msg.error))));
    });
    worker.once("error", (err) => {
      finish(() => reject(err));
    });
    worker.once("exit", (code) => {
      finish(() => reject(new Error(`FUND_ITEM_WORKER_EXIT_${code}:${fundNameForLog}`)));
    });
  });
}
