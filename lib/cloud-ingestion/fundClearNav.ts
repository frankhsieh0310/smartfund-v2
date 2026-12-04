// 2026-12-03（使用者指示，234檔無歷史基金剩餘134檔的歷史淨值來源）：用官方「基金資訊觀測站」
// （fundclear.com.tw，由集保結算所、投信投顧公會、期貨公會共同建置——不是第三方財經媒體）
// 回補過去歷史淨值。
//
// 查證過程（VERIFIED，用built-in browser實測，不是猜測）：這個網站是SPA（Angular），真正的
// 歷史淨值資料是透過內部API（/api/search/fund/query-fund搜尋、
// /api/onshore/fund-basic/query-nav-value/picture取淨值）動態載入，但這兩支API的真實POST
// payload欄位名稱沒有公開文件，試過幾次合理猜測都被伺服器用400拒絕並列出一串欄位名稱（keyword/
// site/fundType/currency/distributionFreq/riskLevel這幾個欄位存在，但值域猜不準）——照使用者
// 「遵守對方網站使用條款」的指示，決定不繼續用猜payload的方式打內部API（那樣已經偏離「用對方
// 網站本來的查詢頁」這個授權範圍，比較接近繞過），改成跟專案裡既有的issuer adapter
// （lib/etf-holdings-engine/adapters/browserUtil.ts）同一套模式：用無頭瀏覽器實際操作這個頁面
// 本來的UI流程（打開搜尋頁、輸入基金名稱、按查詢、點進結果、切到「基金淨值」分頁），完全模擬
// 一個人會做的操作，不碰任何內部API。
//
// 已實測（在built-in browser裡，不是猜測）：搜尋「富邦景氣循環多元資產組合基金」得到8筆結果
// （代碼00666888A~H，分不同幣別/級別），點進任一筆、切到「基金淨值」分頁，會看到完整的
// 「歷史淨值」表格（日期+淨值配對），預設顯示的區間已經涵蓋到基金成立日（這批基金都是7月才
// 成立，history不深，預設區間就夠）。
//
// 2026-12-03 本輪進度（誠實記錄，還沒做完）：下面兩支函式（搜尋、取單一代碼的淨值歷史）本身
// 各自VERIFIED可用——searchFundClearByName()對真實基金名稱能抓到正確的候選代碼清單；
// fetchFundClearNavHistory()對已知代碼能正確取回中英文名稱+淨值歷史（例如對00666888A測出
// "Fubon Economic Cycle Multi-Asset Fund of Fund-A(TWD)"+30筆淨值，數字跟瀏覽器手動查的
// 一致）。**但「哪個候選代碼對應到我們資料庫裡哪一筆基金」這一步的自動比對邏輯還沒做對**：
// 同一個基金家族底下A/B/NA/NB/新臺幣/美元這些級別的中文名稱高度相似，用簡單的字串包含比對
// 測試時出現誤判（例如把「-A新臺幣」錯配到美元的NB級別），不能直接拿來寫入資料庫。這次先不
// 完成整批134檔的比對寫入，只確認資料來源本身可用、把這兩支已驗證的函式留著，比對邏輯要再
// 用幣別+級別代碼雙重核對（不只看名稱字串相似度）才夠嚴謹，留給下一輪。
import { withPage } from "@/lib/etf-holdings-engine/adapters/browserUtil";

export type FundClearSearchHit = { code: string };
export type FundClearNavPoint = { date: string; nav: number }; // date: YYYY-MM-DD

const BASE_URL = "https://www.fundclear.com.tw";
const REQUEST_DELAY_MS = 2_000; // 保守間隔，不猛打

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export async function searchFundClearByName(name: string): Promise<FundClearSearchHit[]> {
  return withPage(async (page) => {
    await page.goto(`${BASE_URL}/fund-search`, { waitUntil: "domcontentloaded", timeout: 30_000 });
    await page.waitForSelector("input", { timeout: 15_000 });
    // 跟搜尋頁上唯一的文字輸入框互動（基金名稱/代碼），不用猜的selector id——用輸入值夠獨特，
    // 直接找page上第一個可見的text input（頁面本身只有這一個搜尋用輸入框）。
    const input = await page.$("input[type='text'], input:not([type])");
    if (!input) throw new Error("FUNDCLEAR_SEARCH_INPUT_NOT_FOUND");
    await input.click();
    await input.type(name, { delay: 20 });
    // 查詢按鈕文字是「查詢」，用XPath文字比對找，避免依賴可能變動的class名稱。
    const [button] = await page.$$("xpath/.//button[contains(., '查詢')]");
    if (!button) throw new Error("FUNDCLEAR_SEARCH_BUTTON_NOT_FOUND");
    await button.click();
    await sleep(2_000);
    const hits = await page.evaluate(() => {
      const anchors = [...document.querySelectorAll("a[href*='fund-basic-info']")];
      const seen = new Set<string>();
      const out: { code: string }[] = [];
      for (const a of anchors) {
        const href = a.getAttribute("href") ?? "";
        const m = href.match(/key=([A-Za-z0-9]+)/);
        if (!m || seen.has(m[1])) continue;
        seen.add(m[1]);
        out.push({ code: m[1] });
      }
      return out;
    });
    return hits;
  });
}

export async function fetchFundClearNavHistory(code: string): Promise<{ name: string; points: FundClearNavPoint[] }> {
  return withPage(async (page) => {
    await page.goto(`${BASE_URL}/fund-basic-info?site=onshore&key=${encodeURIComponent(code)}&tab=fund-nav`, {
      waitUntil: "domcontentloaded", timeout: 30_000,
    });
    await page.waitForFunction(() => document.body.innerText.includes("歷史淨值"), { timeout: 20_000 });
    await sleep(500);
    const text = await page.evaluate(() => document.body.innerText);
    // VERIFIED：基金全名出現在「最新淨值」字樣正上方那一行（例如"富邦景氣循環多元資產組合
    // 基金-A類型(新臺幣)"），用這個錨點往回找最近一個看起來是基金名稱的行，比猜固定DOM
    // selector穩（Angular的class名稱可能隨版本變動，文字內容不會）。
    const navIdx = text.indexOf("最新淨值");
    const before = navIdx >= 0 ? text.slice(0, navIdx) : text;
    const lines = before.split("\n").map((l) => l.trim()).filter(Boolean);
    // 2026-12-03 VERIFIED：這一行正上方通常是「中文名稱」「英文名稱」兩行緊鄰（例如
    // "富邦景氣循環多元資產組合基金-A類型(新臺幣)"接著"Fubon Economic Cycle Multi-Asset Fund
    // of Fund-A(TWD)"），只取最後一行會抓到英文名稱、中文比對永遠對不上——改成把最後兩行
    // 都回傳，呼叫端對中英文名稱都試一次比對。
    const name = lines.slice(-2).join(" / ");

    const idx = text.indexOf("歷史淨值");
    const scope = idx >= 0 ? text.slice(idx) : text;
    const points: FundClearNavPoint[] = [];
    // VERIFIED格式：「YYYY/MM/DD\n淨值數字」交替出現（見這個檔案開頭註解描述的實測畫面）。
    for (const m of scope.matchAll(/(\d{4})\/(\d{2})\/(\d{2})\n([\d.]+)/g)) {
      const [, y, mo, d, navStr] = m;
      const nav = Number(navStr);
      if (Number.isFinite(nav) && nav > 0) points.push({ date: `${y}-${mo}-${d}`, nav });
    }
    return { name, points };
  });
}
