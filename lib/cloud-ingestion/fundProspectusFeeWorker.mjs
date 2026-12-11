// worker_threads進入點（2026-12-03，使用者指示：PDF解析改放獨立執行緒，逾時可強制終止）。
//
// 根因：production連續兩次修法都失敗——先在PDF解析段內部包60秒Promise.race，再在呼叫端外部多
// 包一層60秒Promise.race，兩次deploy後實測都還是整支route卡滿300秒硬上限，連console.error都
// 沒印出來。如果卡住的根因是pdfjs同步解析把event loop整個佔住不放，同一條執行緒裡的計時器
// callback根本排不上，race等於沒接上。worker_threads跑在獨立OS執行緒，worker.terminate()可以
// 從外部強制砍掉，即使對方完全同步阻塞中依然有效（已用一個永不讓出event loop的busy-loop worker
// 本機驗證過：5秒逾時後terminate()確實在3ms內讓worker結束）。
//
// 為什麼這支是純JS、不是從fundProspectusFee.ts匯入：實測過Next 16 Turbopack建置時，
// `new Worker(new URL("./x.ts", import.meta.url))`這個慣用寫法對server route不支援
// （"Module not found: Can't resolve './x.ts'"，建置直接失敗）。改成用outputFileTracingIncludes
// 把這支原始檔「照抄一份」帶進對應route的function bundle、執行時用process.cwd()算出絕對路徑
// 交給new Worker()。這個機制只能照抄純檔案，不會經過webpack/Turbopack轉譯，所以這支必須是
// Node可以直接執行的純JS（不能是TypeScript），也不能import專案裡其他TS檔——下面的擷取邏輯是
// 從fundProspectusFee.ts的extractNomuraProspectusFee()複製過來的純JS版本，兩邊之後如果要改
// 擷取規則（例如新增格式C），要兩個檔案一起改。
import { parentPort, workerData } from "node:worker_threads";

async function fetchWithTimeout(url, init, timeoutMs = 20_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

// 2026-12-09 VERIFIED：production log裡報MOPS_DOWNLOAD_URL_NOT_FOUND的檔名，事後手動重打
// 同一支API全部正常回傳（co_id/filename都對，不是我方拼參數的問題）——是doc.twse.com.tw這支
// 伺服器自己偶發性地在某次請求回傳沒有href的頁面（暫時性問題，不是403/429，是200但內容是空的），
// 比照本專案其他地方（ECB殖利率）已經在用的5xx重試模式，加上2次重試、間隔2秒再放棄。
async function resolveDownloadUrl(filename) {
  const params = new URLSearchParams({ colorchg: "1", step: "9", kind: "E", co_id: "A00032", filename });
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, 2000));
    const res = await fetchWithTimeout("https://doc.twse.com.tw/server-java/t57sb01", {
      method: "POST", body: params, headers: { "Content-Type": "application/x-www-form-urlencoded" },
    });
    const text = await res.text();
    const m = text.match(/href='([^']+\.pdf)'/);
    if (m) return `https://doc.twse.com.tw${m[1]}`;
  }
  throw new Error(`MOPS_DOWNLOAD_URL_NOT_FOUND:${filename}`);
}

function rocToIso(roc) {
  const m = roc.match(/(\d{2,3})年(\d{1,2})月(\d{1,2})日/);
  if (!m) return null;
  const year = Number(m[1]) + 1911;
  return `${year}-${String(m[2]).padStart(2, "0")}-${String(m[3]).padStart(2, "0")}`;
}

function tryFormatA(fullText) {
  const compact = fullText.replace(/\s+/g, "");
  const compactIdx = compact.indexOf("計算方式或金額");
  if (compactIdx < 0) return null;
  let nonWsCount = 0, tableIdx = -1;
  for (let i = 0; i < fullText.length; i++) {
    if (!/\s/.test(fullText[i])) {
      if (nonWsCount === compactIdx) { tableIdx = i; break; }
      nonWsCount++;
    }
  }
  if (tableIdx < 0) return null;
  const scope = fullText.slice(tableIdx, tableIdx + 4000);
  const mgmtIdx = scope.indexOf("經理費");
  const custodianIdx = scope.indexOf("保管費", mgmtIdx + 1);
  const nextSectionMatch = scope.slice(custodianIdx + 3).match(/申購手續費|買回費用|買回收件手續費/);
  if (mgmtIdx < 0 || custodianIdx < 0 || !nextSectionMatch) return null;
  const stripRepeatedHeader = (s) => s.replace(/\n*項\s*目\s*計\s*算\s*方\s*式\s*或\s*金\s*額\n*/g, "");
  return {
    mgmtFeeText: stripRepeatedHeader(scope.slice(mgmtIdx + "經理費".length, custodianIdx)).trim(),
    custodianFeeText: stripRepeatedHeader(scope.slice(custodianIdx + "保管費".length, custodianIdx + 3 + nextSectionMatch.index)).trim(),
  };
}

function tryFormatB(fullText) {
  const headingRe = /[（(][一二三四五六七八九十廿百]+[）)]\s*/g;
  const mgmtHeadingMatch = fullText.match(/[（(][一二三四五六七八九十廿百]+[）)]\s*經理費/);
  const custHeadingMatch = fullText.match(/[（(][一二三四五六七八九十廿百]+[）)]\s*保管費/);
  if (!mgmtHeadingMatch || !custHeadingMatch) return null;
  const mgmtStart = mgmtHeadingMatch.index + mgmtHeadingMatch[0].length;
  const custHeadingStart = custHeadingMatch.index;
  if (custHeadingStart <= mgmtStart) return null;
  const mgmtFeeText = fullText.slice(mgmtStart, custHeadingStart).trim();
  const custStart = custHeadingStart + custHeadingMatch[0].length;
  headingRe.lastIndex = custStart;
  const nextHeadingMatch = headingRe.exec(fullText);
  const custEnd = nextHeadingMatch ? nextHeadingMatch.index : custStart + 2000;
  const custodianFeeText = fullText.slice(custStart, custEnd).trim();
  if (!mgmtFeeText || !custodianFeeText) return null;
  return { mgmtFeeText, custodianFeeText };
}

async function extractNomuraProspectusFee(filename, fundNameForLog) {
  const pdfUrl = await resolveDownloadUrl(filename);
  const res = await fetchWithTimeout(pdfUrl, undefined, 30_000);
  const buf = new Uint8Array(await res.arrayBuffer());
  // 2026-12-20 VERIFIED（第二十輪項目三，取代2026-12-03/12-09兩次對pdfjs-dist內部API的直接修補）：
  // 原本直接`import("pdfjs-dist/legacy/build/pdf.mjs")`繞過pdf-parse這個已經是package.json
  // 直接依賴（不是transitive）、而且官方README明確寫「Supports: Next.js + Vercel」的套件，自己
  // 重新兜DOMMatrix/Path2D/ImageData polyfill、自己處理workerSrc/disableWorker——這幾個月連續
  // 三次修法（workerSrc→disableWorker）都沒解決production的"Cannot find module
  // '.../pdf.worker.mjs'"，因為問題根本不在polyfill或worker參數，而是這個繞過官方API的直接
  // import讓Vercel的output file tracing抓不全pdfjs-dist運行時需要的內部檔案。改用pdf-parse
  // 自己的`PDFParse`類別（它自己的Node build已經處理好這些環境相容問題，不需要任何worker
  // 或DOM polyfill），拿掉所有手刻的polyfill程式碼。
  const { PDFParse } = await import("pdf-parse");
  const parser = new PDFParse({ data: buf });
  let fullText;
  try {
    const result = await parser.getText({ first: 30 });
    fullText = result.text;
  } finally {
    await parser.destroy();
  }
  fullText = fullText.replace(/野村投信\s*\|\s*[^\n]*?證券投資信託基金\s*\d+/g, "\n").replace(/\d+\s*[^\n]*?證券投資信託基金\s*\|\s*野村投信/g, "\n");

  const inceptionMatch = fullText.match(/本基金成立日為(\d{2,3}年\d{1,2}月\d{1,2}日)/);
  const inceptionDate = inceptionMatch ? rocToIso(inceptionMatch[1]) : null;

  const filedMatch = fullText.match(/刊\s*印\s*日\s*期\s*：\s*(\d{2,3})年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/);
  const filedAt = filedMatch ? `${Number(filedMatch[1]) + 1911}-${String(filedMatch[2]).padStart(2, "0")}-${String(filedMatch[3]).padStart(2, "0")}` : null;

  const fees = tryFormatA(fullText) ?? tryFormatB(fullText);
  if (!fees) throw new Error(`NOMURA_FEE_SECTIONS_NOT_FOUND:${fundNameForLog}`);

  return { mgmtFeeText: fees.mgmtFeeText, custodianFeeText: fees.custodianFeeText, inceptionDate, sourceUrl: pdfUrl, filedAt };
}

(async () => {
  const { filename, fundNameForLog } = workerData;
  try {
    const result = await extractNomuraProspectusFee(filename, fundNameForLog);
    parentPort?.postMessage({ ok: true, result });
  } catch (e) {
    parentPort?.postMessage({ ok: false, error: e instanceof Error ? e.message : String(e) });
  }
})();
