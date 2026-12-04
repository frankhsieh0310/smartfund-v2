// 2026-12-05（使用者指示：FundClear查不到的再用MoneyDJ基金頁補，同樣嚴格比對、標明來源）：
// MoneyDJ理財網的境內外基金搜尋（/funddjx/fundsearch.xdjhtm）+ 個別基金的「淨值表」頁
// （/funddj/ya/yp010000.djhtm?a=<代碼>）。
//
// VERIFIED（built-in browser實測）：搜尋頁本來就有的關鍵字欄位＋Enter送出，能找到候選基金清單
// （例如搜尋「國泰主順位資產抵押非投資等級債券基金」，10筆依級別/幣別分列）；點進任一筆會
// 直接落在該基金的「淨值表」頁，有「淨值日期/最新淨值/每日變化/最高淨值(年)/最低淨值(年)」
// 加上「最近30日淨值」表格（日期+淨值+漲跌幅）。
//
// 搜尋頁本身是靠內部API（FundSearchSVC/api/Data/SearchResult，POST）動態載入結果，這支API沒有
// 公開文件、payload欄位是前端內部用的——照跟FundClear一樣的原則（不猜未公開payload、只用
// 官方頁面本來就有的操作方式），改用無頭瀏覽器實際「打字進搜尋框+按Enter」，跟真人操作一致，
// 不直接呼叫那支內部API。
//
// 限制（誠實記錄，不是刻意少做）：淨值表頁本身的表格只顯示最近30天，不像FundClear有30天/
// 60天/90天/一年/三年/五年的範圍切換鈕可以點。頁面上另有「趨勢軌跡」分頁連結
// （/funddj/yp/yp081006.djhtm?a=代碼），原本想查它是否有更長的歷史序列，但這個路徑回應
// HTTP 429——照規則「遇到401/403/429就停下來回報，不准繞過」，沒有重試、沒有換host/header，
// 直接放棄這個分頁，只用「淨值表」頁本來就有的30天資料。這批MoneyDJ回補的基金只有最近30筆
// 淨值，不是完整歷史到成立日（跟FundClear那批不同），寫入提案裡會清楚標示這個差異。
import { withPage } from "@/lib/etf-holdings-engine/adapters/browserUtil";

export type MoneydjSearchHit = { name: string; detailUrl: string };
export type MoneydjNavPoint = { date: string; nav: number };

const SEARCH_URL = "https://www.moneydj.com/funddjx/fundsearch.xdjhtm";

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** 用基金名稱關鍵字搜尋——實際在搜尋頁的文字框打字、按Enter，讀取渲染後的結果列表。 */
export async function searchMoneydjByName(name: string): Promise<MoneydjSearchHit[]> {
  return withPage(async (page) => {
    await page.goto(SEARCH_URL, { waitUntil: "domcontentloaded", timeout: 30_000 });
    const input = await page.waitForSelector("input[type='text']", { timeout: 15_000 });
    if (!input) throw new Error("MONEYDJ_SEARCH_INPUT_NOT_FOUND");
    await input.click();
    await input.type(name, { delay: 15 });
    await page.keyboard.press("Enter");
    await sleep(2_500);
    return page.evaluate(() => {
      const anchors = [...document.querySelectorAll("a[href*='yp010000.djhtm']")];
      const seen = new Set<string>();
      const out: { name: string; detailUrl: string }[] = [];
      for (const a of anchors) {
        const href = a.getAttribute("href") ?? "";
        const text = (a.textContent ?? "").trim();
        if (!href || !text || seen.has(href)) continue;
        seen.add(href);
        out.push({ name: text, detailUrl: href.startsWith("http") ? href : `https://www.moneydj.com${href}` });
      }
      return out;
    });
  });
}

/** 單一基金的「淨值表」頁——最近30日淨值（這個頁面本身的上限，見檔案開頭說明）。 */
export async function fetchMoneydjNav(detailUrl: string): Promise<{ name: string; points: MoneydjNavPoint[] }> {
  return withPage(async (page) => {
    await page.goto(detailUrl, { waitUntil: "domcontentloaded", timeout: 30_000 });
    await page.waitForFunction(() => document.body.innerText.includes("淨值日期"), { timeout: 20_000 });
    await sleep(300);
    const text = await page.evaluate(() => document.body.innerText);
    const title = await page.title();
    const name = title.split("-淨值表")[0]?.trim() || title.trim();

    const navHeaderIdx = text.indexOf("淨值日期");
    const afterHeader = navHeaderIdx >= 0 ? text.slice(navHeaderIdx) : text;
    const latestDateMatch = afterHeader.match(/(\d{4})\/(\d{2})\/(\d{2})/);
    if (!latestDateMatch) return { name, points: [] };
    const latestYear = Number(latestDateMatch[1]);
    const latestMonth = Number(latestDateMatch[2]);

    const navSectionIdx = text.indexOf("最近30日淨值");
    const scope = navSectionIdx >= 0 ? text.slice(navSectionIdx) : text;
    const points: MoneydjNavPoint[] = [];
    const seenDates = new Set<string>();
    for (const m of scope.matchAll(/(\d{2})\/(\d{2})\t([\d.]+)\t-?[\d.]+%/g)) {
      const [, mo, d, navStr] = m;
      const month = Number(mo);
      const year = month > latestMonth ? latestYear - 1 : latestYear;
      const date = `${year}-${mo}-${d}`;
      const nav = Number(navStr);
      if (!Number.isFinite(nav) || nav <= 0 || seenDates.has(date)) continue;
      seenDates.add(date);
      points.push({ date, nav });
    }
    points.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    return { name, points };
  });
}
