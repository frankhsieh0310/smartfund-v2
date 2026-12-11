import { listNomuraFilings } from "./lib/cloud-ingestion/fundProspectusFee.ts";
import { Worker } from "node:worker_threads";
import { fileURLToPath } from "node:url";

const filings = await listNomuraFilings();
const sample = [...filings.values()].slice(0, 3);
console.log("sample funds:", JSON.stringify(sample, null, 2));

for (const row of sample) {
  const result = await new Promise((resolve, reject) => {
    const worker = new Worker(fileURLToPath(new URL("./lib/cloud-ingestion/fundProspectusFeeWorker.mjs", import.meta.url)), {
      workerData: { filename: row.filename, fundNameForLog: row.fundName },
    });
    const timer = setTimeout(() => { worker.terminate(); reject(new Error("TIMEOUT")); }, 60_000);
    worker.once("message", (msg) => { clearTimeout(timer); resolve(msg); });
    worker.once("error", (err) => { clearTimeout(timer); reject(err); });
  });
  console.log(`=== ${row.fundName} ===`);
  console.log(JSON.stringify(result, null, 2));
}
