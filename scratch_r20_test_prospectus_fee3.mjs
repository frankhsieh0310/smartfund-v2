import { Worker } from "node:worker_threads";
import { fileURLToPath } from "node:url";

async function run(filename, fundNameForLog) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(fileURLToPath(new URL("./lib/cloud-ingestion/fundProspectusFeeWorker.mjs", import.meta.url)), {
      workerData: { filename, fundNameForLog },
    });
    const timer = setTimeout(() => { worker.terminate(); reject(new Error("TIMEOUT")); }, 60_000);
    worker.once("message", (msg) => { clearTimeout(timer); worker.terminate(); resolve(msg); });
    worker.once("error", (err) => { clearTimeout(timer); reject(err); });
  });
}

const r = await run("202609_A00032_E29_3.pdf", "野村高科技基金");
console.log(JSON.stringify(r, null, 2));
process.exit(0);
