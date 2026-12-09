// 境內基金公開說明書「經理費率／保管費率」原文擷取（2026-11-03使用者核准，野村投信試點）。
//
// 來源：公開資訊觀測站(mops.twse.com.tw) → 基金公開說明書查詢（發行公司代號查詢），VERIFIED
// 用POST真正的查詢表單（不是猜網址）得到 doc.twse.com.tw 的檔案清單，每筆是一個PDF檔名；
// 用readfile2()同一套POST流程換到帶時間戳記的真正下載連結，下載後用pdfjs-dist讀純文字，
// 正則擷取「項 目 計 算 方 式 或 金 額」表格附近「經理費」「保管費」兩段原文——照抄，不計算、
// 不四捨五入、不轉成單一數字（多級距費率會整段保留）。
//
// 已VERIFIED 5檔（野村鴻運/中小/高科技/平衡/貨幣市場）格式一致可解析，但不同投信的公開說明書
// 格式差異很大，這個正則目前只保證對野村投信（E開頭檔名、「項 目 計 算 方 式 或 金 額」固定
// 表頭）有效，延伸到其他投信前需要重新核對格式。

// 2026-11-05 VERIFIED（根因：2026-11-05 00:33 UTC起連續4筆SITCA_NAV_SYNC卡死IN_PROGRESS）:
// 這個檔案裡4個fetch()原本全部沒有timeout/AbortController，是今天FUND_PROSPECTUS_FEE_WRITE第
// 一次真的打開寫入後，SITCA_NAV_SYNC這支cron（併跑野村費率同步）第一次整天的第一次呼叫
// (00:33 UTC)就卡住——Node原生fetch沒有逾時就一路等到doc.twse.com.tw或mopsov.twse.com.tw某次
// 回應停住，整支route超過maxDuration=300秒被Vercel外部砍掉，finishRun從未被呼叫，
// production_scheduler_runs那筆永遠卡在IN_PROGRESS，後面3次整點呼叫也接連卡住（目前已先把
// FUND_PROSPECTUS_FEE_WRITE改回off止血）。修正：每個fetch都加20秒AbortController逾時。
async function fetchWithTimeout(url: string, init?: RequestInit, timeoutMs = 20_000): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export type ProspectusFeeResult = {
  mgmtFeeText: string;
  custodianFeeText: string;
  inceptionDate: string | null; // YYYY-MM-DD
  sourceUrl: string;
  filedAt: string | null; // 公開說明書刊印日期 YYYY-MM-DD，擷取不到就null
};

// 2026-11-03：手動核對過的5檔試點（dry-run驗證格式正確），自動清單解析見listNomuraFilings()。
export const NOMURA_PROSPECTUS_FILENAME: Record<string, string> = {
  "野村鴻運基金": "202512_A00032_E20_4.pdf",
  "野村中小基金": "202509_A00032_E08_4.pdf",
  "野村高科技基金": "202509_A00032_E29_4.pdf",
  "野村平衡基金": "202512_A00032_E05_4.pdf",
  "野村貨幣市場基金": "202512_A00032_E26_4.pdf",
};

export type NomuraFilingRow = { fundName: string; yearMonth: string; filename: string };

// 自動解析MOPS「基金公開說明書」清單頁（co_id=A00032=野村投信），回傳每檔基金最新一期的
// 公開說明書檔名。用POST查詢表單（跟readfile2()同一套流程，不是猜網址）換到doc.twse.com.tw的
// 清單頁，用big5解碼（VERIFIED：原始頁面是big5編碼，直接用UTF-8讀會整頁亂碼）後解析<tr><td>
// 表格列。查114+115兩個年度（ROC年度切換期間新舊兩年都可能有最新一期），同一檔基金取年月最大
// 的那筆。
export async function listNomuraFilings(): Promise<Map<string, NomuraFilingRow>> {
  async function fetchYear(year: string): Promise<NomuraFilingRow[]> {
    const params1 = new URLSearchParams({
      step: "1", firstin: "1", off: "1", pathname: "/mops/web/t57sb01_q7", TYPEK: "all",
      CK: "2", co_id: "A00032", year,
    });
    const res1 = await fetchWithTimeout("https://mopsov.twse.com.tw/mops/web/ajax_t57sb01_q7", {
      method: "POST", body: params1, headers: { "Content-Type": "application/x-www-form-urlencoded" },
    });
    const text1 = await res1.text();
    const m = text1.match(/window\.open\('([^']+)'/);
    if (!m) return [];
    const res2 = await fetchWithTimeout(m[1]);
    const buf = await res2.arrayBuffer();
    const html = new TextDecoder("big5").decode(buf);
    const rows: NomuraFilingRow[] = [];
    const trRe = /<tr>([\s\S]*?)<\/tr>/g;
    let tm: RegExpExecArray | null;
    while ((tm = trRe.exec(html))) {
      const tds = [...tm[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((x) => x[1].replace(/&nbsp;/g, "").trim());
      if (tds.length < 11) continue;
      const fundName = tds[4];
      const yearMonth = tds[5];
      const reportType = tds[6];
      const filenameMatch = tds[10].match(/>([^<]+\.pdf)</);
      if (!fundName || !filenameMatch || reportType !== "基金公開說明書") continue;
      rows.push({ fundName, yearMonth, filename: filenameMatch[1] });
    }
    return rows;
  }

  function yearMonthKey(ym: string): number {
    const m = ym.match(/(\d+)\s*年\s*(\d+)月/);
    return m ? Number(m[1]) * 100 + Number(m[2]) : 0;
  }

  const all = [...(await fetchYear("114")), ...(await fetchYear("115"))];
  const latestByFund = new Map<string, NomuraFilingRow & { key: number }>();
  for (const r of all) {
    const key = yearMonthKey(r.yearMonth);
    const existing = latestByFund.get(r.fundName);
    if (!existing || key > existing.key) latestByFund.set(r.fundName, { ...r, key });
  }
  const result = new Map<string, NomuraFilingRow>();
  for (const [name, row] of latestByFund) result.set(name, { fundName: row.fundName, yearMonth: row.yearMonth, filename: row.filename });
  return result;
}

// 2026-12-09 VERIFIED：production log裡報MOPS_DOWNLOAD_URL_NOT_FOUND的檔名，事後手動重打
// 同一支API全部正常回傳（co_id/filename都對，不是我方拼參數的問題）——是doc.twse.com.tw這支
// 伺服器自己偶發性地在某次請求回傳沒有href的頁面（暫時性問題，不是403/429，是200但內容是空的），
// 比照本專案其他地方（ECB殖利率）已經在用的5xx重試模式，加上2次重試、間隔2秒再放棄。跟
// fundProspectusFeeWorker.mjs是同一份邏輯的兩份拷貝，改一邊要兩邊一起改（見該檔案開頭註解）。
async function resolveDownloadUrl(filename: string): Promise<string> {
  // 走跟列表頁同一套readfile2() POST流程換出帶時間戳的真正下載連結。
  const params = new URLSearchParams({ colorchg: "1", step: "9", kind: "E", co_id: "A00032", filename });
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, 2000));
    const res = await fetchWithTimeout("https://doc.twse.com.tw/server-java/t57sb01", { method: "POST", body: params, headers: { "Content-Type": "application/x-www-form-urlencoded" } });
    const text = await res.text();
    const m = text.match(/href='([^']+\.pdf)'/);
    if (m) return `https://doc.twse.com.tw${m[1]}`;
  }
  throw new Error(`MOPS_DOWNLOAD_URL_NOT_FOUND:${filename}`);
}

// 2026-12-03：extractNomuraProspectusFee()（main thread版、用pdfjs-dist解析PDF）已經刪除——
// 改成只在fundProspectusFeeWorker.mjs的worker_threads裡解析（見該檔案開頭註解的完整原因）。
// 這裡留著resolveDownloadUrl()給worker以外的流程用，但不再在這支main-thread模組裡import
// pdfjs-dist：main thread的route如果還import這支檔案，Turbopack會把pdfjs-dist連帶打進
// route自己的bundle，而main thread的bundle跟worker.mjs各自獨立打包、檔案佈局不同，pdfjs
// 內部找自己worker檔(pdf.worker.mjs)的相對路徑在main thread這邊的bundle佈局下會失效
// （2026-12-03 VERIFIED：正是這個狀況讓worker.mjs那邊也連帶報錯"Cannot find module
// '/var/task/.next/server/chunks/pdf.worker.mjs'"——pdfjs-dist同時被main thread的Turbopack
// bundle跟worker.mjs的裸檔案兩種方式載入，Node的模組快取讓两邊路徑互相干擾）。拿掉這裡的
// import後，pdfjs-dist只會透過worker.mjs那條乾淨、未經打包的路徑載入。
