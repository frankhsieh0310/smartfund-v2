// MoneyDJ fund disclosed-holdings fetch + persist.
//
// 2026-11-29（使用者核准，上架前必修，757檔重複列修正）: 這份檔案開頭原本說要跟
// scripts/data/global-fund/run-fund-moneydj-disclosure.ts「KEEP IN SYNC」，但那支CLI腳本已經不
// 存在於這個repo（grep整個repo/tw-data-updater都查不到），這條同步規則已經過時——這個檔案現在是
// MoneyDJ基金揭露寫入的唯一入口，不是兩份要互相同步的程式碼。

import { load } from "cheerio";
import type { PrismaClient } from "@prisma/client";

// Must match scripts/data/global-fund/run-fund-moneydj-disclosure.ts exactly so cloud + local
// writes share the same dedup key and never double-ingest.
export const MONEYDJ_SOURCE = "MONEYDJ_PUBLIC_DISCLOSURE";
export const MONEYDJ_ADVISORY_LOCK = "smartfund:fund-moneydj-disclosure:v1";

export type DisclosedHolding = { name: string; weight: number; country: string | null; rawName: string };

// 2026-10-25（使用者核准範圍）: MoneyDJ 有些版面把持股名稱、產業、國家用逗號塞進同一個欄位，
// 例如「NVIDIA CORP,資訊科技,美國」或「AbbVie,美國,生物科技」(國家跟產業順序不固定，不能用
// 位置判斷)。只把「逗號分隔的片段裡，剛好等於已知中文國家名稱」的那一段拆出來存到 country
// 欄位（轉成跟現有 holdings.country 慣例一致的英文全名，例如 BLACKROCK_OFFICIAL_CSV 來源用的
// "United States"/"Hong Kong"），名稱只保留第一段（逗號前）。沒有命中已知國家名稱的片段，原樣
// 丟棄（不是產業分類欄位目前的需求），country 維持 NULL，不猜測、不改變既有行為。
const MONEYDJ_CJK_COUNTRY_TO_EN: Record<string, string> = {
  "美國": "United States", "台灣": "Taiwan", "中國": "China", "香港": "Hong Kong",
  "日本": "Japan", "韓國": "South Korea", "南韓": "South Korea", "英國": "United Kingdom",
  "德國": "Germany", "法國": "France", "荷蘭": "Netherlands", "瑞士": "Switzerland",
  "瑞典": "Sweden", "義大利": "Italy", "加拿大": "Canada", "西班牙": "Spain",
  "愛爾蘭": "Ireland", "比利時": "Belgium", "澳洲": "Australia", "盧森堡": "Luxembourg",
  "新加坡": "Singapore", "印度": "India", "以色列": "Israel", "巴西": "Brazil",
  "墨西哥": "Mexico", "丹麥": "Denmark", "挪威": "Norway", "芬蘭": "Finland", "奧地利": "Austria",
};

function splitHoldingNameCountry(raw: string): { name: string; country: string | null } {
  const parts = raw.split(",").map((p) => p.trim());
  if (parts.length < 2) return { name: raw, country: null };
  let country: string | null = null;
  for (const part of parts.slice(1)) {
    if (MONEYDJ_CJK_COUNTRY_TO_EN[part]) { country = MONEYDJ_CJK_COUNTRY_TO_EN[part]; break; }
  }
  return { name: parts[0], country };
}
export type MoneydjDisclosure = {
  url: string;
  date: string; // YYYY-MM-DD (資料月份)
  holdings: DisclosedHolding[];
  scope: "TOP_10_DISCLOSED" | "TOP_5_DISCLOSED" | "OTHER_PARTIAL_DISCLOSURE";
};

export class MoneydjHttpError extends Error {
  readonly httpStatus: number;
  readonly retryAfter: string | null;
  constructor(httpStatus: number, retryAfter: string | null) {
    super(`MONEYDJ_HTTP_${httpStatus}`);
    this.name = "MoneydjHttpError";
    this.httpStatus = httpStatus;
    this.retryAfter = retryAfter;
  }
}

// 2026-10-19（使用者核准範圍）: 三種「沒有真正持股資料寫入」的情況必須用不同的錯誤類別區分，
// 不准再全部當同一種「MISSING」籠統排除健康報告異常——只有 genuinely-no-data 這一種才是真的
// 可以不計入異常的「來源無資料」。
//
//   1. MoneydjHoldingsNotDisclosedError：頁面在這支基金自己的「-投資明細」區塊裡，明確顯示
//      「目前無投資明細資料」這段文字——這是 MoneyDJ 官方自己講的「這支基金本來就沒有這份資料」，
//      唯一真正該算「來源無資料、不算異常」的情況。
//   2. MoneydjHoldingsNameOnlyError：頁面有「投資名稱」欄位、確實列出個股/債券名稱，但「比例」
//      欄位整欄是空的（例如只公佈前五/十大個股名稱，不公佈權重）。這不是「沒有資料」，是「有資料
//      但沒有比例」——不准自己估算比例，也不能用舊的 NOT NULL weight 欄位硬塞一個假數字，所以
//      目前仍然不會寫進 holdings 表（需要先把 weight 欄位改成可為 NULL 的 migration，需要另外
//      核准），但要用這個專屬錯誤類別清楚標示「這是已知、可辨識的資料型態，不是解析失敗」，跟
//      下面第 3 類「真的解析不出來」分開看。
//   3. 其餘情況（Error("MONEYDJ_HOLDINGS_PARSE_FAILED")）：頁面上找不到「目前無投資明細資料」
//      這段文字，也抽不出任何一筆持股——代表頁面格式跟現有兩種已知格式都對不上，是真正的解析
//      程式錯誤，一律算異常、列出基金代號。
export class MoneydjHoldingsNotDisclosedError extends Error {
  constructor() {
    super("MONEYDJ_HOLDINGS_NOT_DISCLOSED");
    this.name = "MoneydjHoldingsNotDisclosedError";
  }
}

export class MoneydjHoldingsNameOnlyError extends Error {
  readonly names: string[];
  readonly date: string; // YYYY-MM-DD (資料月份), same provenance as a normal disclosure's date
  constructor(names: string[], date: string) {
    super("MONEYDJ_HOLDINGS_NAME_ONLY_NO_WEIGHT");
    this.name = "MoneydjHoldingsNameOnlyError";
    this.names = names;
    this.date = date;
  }
}

export async function fetchMoneydjDisclosure(moneydjCode: string): Promise<MoneydjDisclosure> {
  const url = `https://www.moneydj.com/funddj/yp/yp013000.djhtm?a=${encodeURIComponent(moneydjCode)}&topc=`;
  const response = await fetch(url, {
    headers: { "user-agent": "Mozilla/5.0 SmartFund Fund Research/1.0" },
    // 2026-10-31（使用者核准，MoneyDJ卡死保護）: 從30秒降到20秒，跟其他MoneyDJ對外請求一致。
    signal: AbortSignal.timeout(20_000),
  });
  if (response.status === 403 || response.status === 429) {
    throw new MoneydjHttpError(response.status, response.headers.get("retry-after"));
  }
  if (!response.ok) throw new Error(`MONEYDJ_HTTP_${response.status}`);

  const html = new TextDecoder("big5").decode(await response.arrayBuffer());
  const $ = load(html);

  // Collect holdings rows first, and remember which <table> each one lives in — the disclosure date
  // must come from that SAME table's own text, never from anywhere else on the page. A code MoneyDJ
  // doesn't recognize (e.g. an ISIN passed where it expects its own short fund code) can render a
  // fallback page that still has an unrelated "資料月份：" string elsewhere (nav, footer, an ad), and a
  // whole-body regex has no way to tell that apart from the real one next to the actual holdings.
  //
  // 2026-10-19: MoneyDJ renders holdings in (at least) two different table layouts, and the original
  // code here only handled one of them. Verified live against a 10-fund random sample pulled from 30h
  // of CLOUD_MONEYDJ_FUND MONEYDJ_DISCLOSED_HOLDINGS_MISSING failures: 9 of 10 actually had a real
  // holdings table on the page, wrongly discarded by this parser -- only 1 of 10 (a bond fund) had no
  // holdings table at all (genuinely correct as no-data).
  //   Format A (2 <td> per <tr>, "投資名稱 | 比例"): weight cell is "N.NN%" -- the pre-existing branch
  //   below handles this correctly as-is. A blank/&nbsp; weight cell here (funds that only publish
  //   top 5/10 holding NAMES, no weight at all) is tracked separately as nameOnlyNames, below.
  //   Format B (4 or 8 <td> per <tr>, two side-by-side groups of "投資名稱 | 投資(千股) | 比例 | 增減"):
  //   this is the MORE COMMON real-world layout (confirmed on equity, balanced, and bond-with-named-
  //   issues funds alike). The 比例 (percentage) cell here is a BARE NUMBER with NO "%" suffix (e.g.
  //   "9.49") -- the "%"-suffixed value lives in the separate 增減 (day-change) column, not 比例. Not
  //   handled at all before this fix (cells.length was never 2, so the whole row was skipped).
  // The page has several OTHER tables above the real holdings block (region/industry/category
  // breakdowns) whose rows can accidentally look numeric-shaped too. Scope strictly to the
  // table(s) whose own direct text contains "投資明細" (the "<fund name>-投資明細" caption row) --
  // never scan every <tr> on the whole page, or those earlier tables produce false-positive rows.
  const holdings: DisclosedHolding[] = [];
  const nameOnlyNames: string[] = [];
  const holdingsTables = new Set<ReturnType<typeof $>>();
  // Locate the OUTER wrapper table(s) that actually carry a "<fund name>-投資明細" caption cell --
  // cheerio/htmlparser2 may insert an implicit <tbody>, so walk up from the caption <td> itself
  // (closest("table")) rather than assuming <tr> is a direct child of <table>.
  const captionCandidates = $("td").filter((_, el) => $(el).text().includes("投資明細"));
  const scopedTables = new Set<ReturnType<typeof $>>();
  captionCandidates.each((_, el) => {
    const $table = $(el).closest("table");
    if ($table.length) scopedTables.add($table);
  });
  scopedTables.forEach(($table) => {
    $table.find("tr").each((__, row) => {
      const rawCells = $(row)
        .find("td")
        .map((___, cell) => $(cell).text().replace(/\s+/g, " ").trim())
        .get();

      // Format A: exactly 2 cells, "投資名稱 | N.NN%".
      if (rawCells.length === 2) {
        const [name, pctCell] = rawCells;
        if (!name || name.includes("投資名稱")) return;
        const weightMatch = pctCell.match(/^(\d+(?:\.\d+)?)%$/);
        if (weightMatch) {
          const weight = Number(weightMatch[1]);
          if (Number.isFinite(weight)) {
            const cleaned = splitHoldingNameCountry(name);
            holdings.push({ name: cleaned.name, weight, country: cleaned.country, rawName: name });
            holdingsTables.add($table);
          }
          return;
        }
        // Name present, weight cell blank/unparseable (not even an unformatted number) -- a known,
        // recognized "names only, no weight disclosed" row shape. Track separately; never fabricate
        // a weight for it.
        if (pctCell === "" || pctCell === " ") nameOnlyNames.push(name);
        return;
      }

      // Format B: repeating 4-cell groups, "投資名稱 | 投資(千股) | 比例(無%) | 增減". Handles both
      // a single group (4 cells, odd fund out at the end) and the common 2-group/8-cell row.
      if (rawCells.length > 0 && rawCells.length % 4 === 0) {
        for (let i = 0; i < rawCells.length; i += 4) {
          const name = rawCells[i];
          const pctCell = rawCells[i + 2];
          if (!name || name.includes("投資名稱")) continue;
          const weightMatch = pctCell.match(/^(\d+(?:\.\d+)?)$/);
          if (!weightMatch) continue;
          const weight = Number(weightMatch[1]);
          if (Number.isFinite(weight)) {
            const cleaned = splitHoldingNameCountry(name);
            holdings.push({ name: cleaned.name, weight, country: cleaned.country, rawName: name });
            holdingsTables.add($table);
          }
        }
      }
    });
  });
  // Date must be found inside one of the scoped tables — not the page body. The caption is
  // sometimes just outside the <table> tag itself, so also check the immediate parent — still
  // bounded to this specific holdings block, never the whole page.
  const findDate = (tables: Set<ReturnType<typeof $>>): string | undefined => {
    for (const table of tables) {
      const scope = table.text() + " " + table.parent().text();
      const match = scope.match(/資料月份：\s*(\d{4}\/\d{2}\/\d{2})/);
      if (match) return match[1].replaceAll("/", "-");
    }
    return undefined;
  };

  if (!holdings.length) {
    // Genuinely no data: MoneyDJ's own page says so, inside this fund's own 投資明細 block.
    const explicitlyNoData = [...scopedTables].some(($table) => $table.text().includes("目前無投資明細資料"));
    if (explicitlyNoData) throw new MoneydjHoldingsNotDisclosedError();
    // Known shape, just no weight -- not a parse bug, but nothing valid to persist yet either
    // (holdings.weight is NOT NULL; making it nullable needs a separate, approved schema change).
    // Uses the full scopedTables set for the date (not holdingsTables, which stays empty here
    // since no weighted holding was ever pushed) -- same table the names themselves came from.
    if (nameOnlyNames.length) {
      const nameOnlyDate = findDate(scopedTables);
      if (!nameOnlyDate) throw new Error("MONEYDJ_DISCLOSURE_DATE_MISSING");
      throw new MoneydjHoldingsNameOnlyError(nameOnlyNames, nameOnlyDate);
    }
    // Neither of the above: page format doesn't match anything recognized. A real parser bug.
    throw new Error("MONEYDJ_HOLDINGS_PARSE_FAILED");
  }

  const date = findDate(holdingsTables);
  // No reliable date found in the holdings table itself: do not fall back to the page body, do not
  // guess, do not use today's fetch date. The caller must treat this as "date unavailable", not
  // persist a fabricated as_of_date.
  if (!date) throw new Error("MONEYDJ_DISCLOSURE_DATE_MISSING");
  if (new Date(date).getTime() > Date.now()) throw new Error(`MONEYDJ_DISCLOSURE_DATE_IMPLAUSIBLE:${date}`);

  const scope =
    holdings.length === 10
      ? "TOP_10_DISCLOSED"
      : holdings.length === 5
        ? "TOP_5_DISCLOSED"
        : "OTHER_PARTIAL_DISCLOSURE";
  return { url, date, holdings: holdings.slice(0, 20), scope };
}

/**
 * Idempotent persist of one fund's disclosed holdings. A new 資料月份 => new filing_id => new rows;
 * re-running the same month rewrites identical rows (ON CONFLICT upsert). Never deletes prior data.
 * Returns { rowsPersisted, isNewMonth }.
 */
export async function persistMoneydjDisclosure(
  prisma: PrismaClient,
  input: { fundId: string; shareClassId: string | null; moneydjCode: string; disclosure: MoneydjDisclosure },
): Promise<{ rowsPersisted: number; isNewMonth: boolean }> {
  const { fundId, shareClassId, moneydjCode, disclosure } = input;
  const filingId = `moneydj:${moneydjCode.toLowerCase()}:${disclosure.date}`;

  const priorMonth = await prisma.$queryRawUnsafe<Array<{ max: Date | null }>>(
    `SELECT MAX(as_of_date) AS max FROM holdings WHERE fund_id = $1 AND source = $2`,
    fundId,
    MONEYDJ_SOURCE,
  );
  const priorMax = priorMonth[0]?.max ? new Date(priorMonth[0].max).toISOString().slice(0, 10) : null;
  const isNewMonth = !priorMax || disclosure.date > priorMax;

  await prisma.$transaction(
    async (tx) => {
      const lock = await tx.$queryRawUnsafe<Array<{ locked: boolean }>>(
        `SELECT pg_try_advisory_xact_lock(hashtext($1)) AS locked`,
        MONEYDJ_ADVISORY_LOCK,
      );
      if (!lock[0]?.locked) throw new Error("MONEYDJ_DISCLOSURE_SINGLE_WRITER_LOCKED");
      for (const [index, holding] of disclosure.holdings.entries()) {
        // 2026-10-21 夜間（使用者核准）: 跟 persistNameOnlyHoldings 同一種bug（VERIFIED live:
        // MFZP3在2026-10-21整天每次MoneyDJ排程都是Postgres 42804「column "id" is of type uuid but
        // expression is of type text」），這裡的INSERT同樣是把globalThis.crypto.randomUUID()這個
        // JS字串綁到$1、沒有對uuid欄位做cast——那邊已經改成gen_random_uuid()伺服器端產生，這裡當時
        // 漏改。比照同樣的修法。
        await tx.$executeRawUnsafe(
          `INSERT INTO holdings
             (id, asset_type, fund_id, share_class_id, as_of_date, rank, holding_name, holding_code,
              weight, security_id, source, source_record_id, filing_id, weight_method, country, created_at)
           VALUES (gen_random_uuid(), 'FUND', $1, $2, $3::date, $4, $5, NULL, $6, NULL, $7, $8, $9, $10, $11, CURRENT_TIMESTAMP)
           ON CONFLICT (fund_id, source, filing_id, rank) WHERE fund_id IS NOT NULL AND source IS NOT NULL AND filing_id IS NOT NULL
           DO UPDATE SET holding_name = EXCLUDED.holding_name, source_record_id = EXCLUDED.source_record_id,
                         weight = EXCLUDED.weight, weight_method = EXCLUDED.weight_method, country = EXCLUDED.country`,
          fundId,
          shareClassId,
          disclosure.date,
          index + 1,
          holding.name,
          holding.weight,
          MONEYDJ_SOURCE,
          // 2026-11-29（使用者核准，上架前必修，757檔重複列修正）: 原本ON CONFLICT的衝突目標是
          // (fund_id, source, filing_id, source_record_id)，而source_record_id組進了rawName（清洗前
          // 原始文字）——MoneyDJ官方頁面上權重打平(tie)的個股，不同次抓取之間排序不穩定，同一個
          // rank可能對應到不同公司名稱，導致source_record_id跟著變、ON CONFLICT找不到舊列可以
          // UPDATE，變成另外INSERT一列重複資料（VERIFIED全資料庫範圍：757檔基金受影響）。改成
          // 衝突目標直接用(fund_id, source, filing_id, rank)這組「頁面揭露順序」本身當唯一鍵
          // （新的partial unique index，見本輪SQL提案），不管MoneyDJ怎麼重新排序同權重的個股，
          // 同一個名次永遠對應同一列、UPDATE覆蓋而不是新增。source_record_id欄位保留寫入（改成
          // EXCLUDED覆蓋），純粹供除錯/追溯用，不再是唯一性判斷的依據。
          `${disclosure.date}:${index + 1}:${holding.rawName}`,
          filingId,
          disclosure.scope,
          holding.country,
        );
      }
    },
    { maxWait: 10_000, timeout: 20_000 }, // 2026-10-31（使用者核准，MoneyDJ卡死保護）: 60秒降到20秒
  );

  const readback = await prisma.$queryRawUnsafe<Array<{ rows: number }>>(
    `SELECT COUNT(*)::int AS rows FROM holdings WHERE fund_id = $1 AND source = $2 AND filing_id = $3`,
    fundId,
    MONEYDJ_SOURCE,
    filingId,
  );
  const rowsPersisted = Number(readback[0]?.rows ?? 0);
  if (rowsPersisted !== disclosure.holdings.length) throw new Error("MONEYDJ_DISCLOSURE_READBACK_FAILED");
  return { rowsPersisted, isNewMonth };
}

/**
 * 2026-10-22（使用者核准，共用資料庫負載第二項）: 批次版本的persistMoneydjDisclosure——把多檔
 * 基金的holdings寫入包進同一個transaction（同一個advisory lock只取一次），讓holdings表上的
 * 觸發器鏈（enqueue_reverse_products -> reverse_refresh_queue -> flush_reverse_products ->
 * refresh_reverse_products）只在這個transaction commit時觸發一次，而不是每檔基金各自觸發一次。
 * 寫入邏輯跟單檔版本逐行對應，沒有改SQL本身；只是把「每檔開一個transaction」改成「這批開一個
 * transaction」。readback驗證搬到transaction commit之後，逐檔確認（沿用原本的失敗即丟錯語意）。
 */
export async function persistMoneydjDisclosureBatch(
  prisma: PrismaClient,
  items: Array<{ fundId: string; shareClassId: string | null; moneydjCode: string; disclosure: MoneydjDisclosure }>,
): Promise<Array<{ fundId: string; rowsPersisted: number; isNewMonth: boolean; readbackOk: boolean }>> {
  if (items.length === 0) return [];

  const priorMaxRows = await prisma.$queryRawUnsafe<Array<{ fund_id: string; max: Date | null }>>(
    `SELECT fund_id, MAX(as_of_date) AS max FROM holdings WHERE fund_id = ANY($1) AND source = $2 GROUP BY fund_id`,
    items.map((i) => i.fundId),
    MONEYDJ_SOURCE,
  );
  const priorMaxByFund = new Map(priorMaxRows.map((r) => [r.fund_id, r.max ? new Date(r.max).toISOString().slice(0, 10) : null]));
  const filingIdByFund = new Map(items.map((i) => [i.fundId, `moneydj:${i.moneydjCode.toLowerCase()}:${i.disclosure.date}`]));

  await prisma.$transaction(
    async (tx) => {
      const lock = await tx.$queryRawUnsafe<Array<{ locked: boolean }>>(
        `SELECT pg_try_advisory_xact_lock(hashtext($1)) AS locked`,
        MONEYDJ_ADVISORY_LOCK,
      );
      if (!lock[0]?.locked) throw new Error("MONEYDJ_DISCLOSURE_SINGLE_WRITER_LOCKED");
      for (const item of items) {
        const filingId = filingIdByFund.get(item.fundId)!;
        for (const [index, holding] of item.disclosure.holdings.entries()) {
          await tx.$executeRawUnsafe(
            `INSERT INTO holdings
               (id, asset_type, fund_id, share_class_id, as_of_date, rank, holding_name, holding_code,
                weight, security_id, source, source_record_id, filing_id, weight_method, country, created_at)
             VALUES (gen_random_uuid(), 'FUND', $1, $2, $3::date, $4, $5, NULL, $6, NULL, $7, $8, $9, $10, $11, CURRENT_TIMESTAMP)
             ON CONFLICT (fund_id, source, filing_id, rank) WHERE fund_id IS NOT NULL AND source IS NOT NULL AND filing_id IS NOT NULL
             DO UPDATE SET holding_name = EXCLUDED.holding_name, source_record_id = EXCLUDED.source_record_id,
                           weight = EXCLUDED.weight, weight_method = EXCLUDED.weight_method, country = EXCLUDED.country`,
            item.fundId,
            item.shareClassId,
            item.disclosure.date,
            index + 1,
            holding.name,
            holding.weight,
            MONEYDJ_SOURCE,
            // 同單檔版本（見上面persistMoneydjDisclosure的2026-11-29註解）：衝突目標改成
            // (fund_id, source, filing_id, rank)，不再依賴含rawName的source_record_id判斷唯一性。
            `${item.disclosure.date}:${index + 1}:${holding.rawName}`,
            filingId,
            item.disclosure.scope,
            holding.country,
          );
        }
      }
    },
    { maxWait: 10_000, timeout: 20_000 }, // 2026-10-31（使用者核准，MoneyDJ卡死保護）: 90秒降到20秒
  );

  // 2026-11-28（VERIFIED，使用者核准修正——「一檔readback不符，拖累同批其他檔一起被誤報失敗」）:
  // 這個迴圈原本一遇到第一檔 rowsPersisted !== disclosure.holdings.length 就立刻throw，整批
  // (innerBatchSize檔)剩下的檔案完全沒機會做readback驗證。外層route.ts的flush()接住這個例外之後，
  // 把「整個flushedBuffer」全部計入failed、全部套用同一個錯誤訊息（含那一檔的fundId）——
  // VERIFIED production: 2026-11-28 10:00:53那次run，sample_failures顯示ACCP42、FLZO9跟
  // ACFH105三個不同基金代碼，全部共享同一句"MONEYDJ_DISCLOSURE_READBACK_FAILED:
  // f779ecf2-..."（那個uuid其實就是ACFH105自己的fund_id）——直接查holdings表證實ACCP42、FLZO9
  // 當次最新一筆filing實際上剛好是10筆、跟disclosure.holdings.length完全吻合，是被ACFH105
  // 拖累，根本沒有真的解析/寫入失敗。這裡改成逐檔做完整個迴圈的readback驗證（不在第一個不符時
  // 就中斷/throw），用readbackOk區分「這一檔」是否真的不符，讓呼叫端只對真正不符的那一檔計入
  // failed，其他檔正常算成功——不影響任何SQL寫入邏輯本身，純粹是「要不要把這個已知落差正確歸因
  // 到正確的那一檔」的回報邏輯修正。
  //
  // ACFH105 readback不符的真正根因另有記錄（VERIFIED: holdings表對同一個(fund_id, filing_id)
  // 已經累積了12列，而不是預期的10列——因為既有的ON CONFLICT key把「清洗前的原始名稱文字」
  // (rawName)當成key的一部分，MoneyDJ官方頁面上權重打平(tie)的個股，不同次抓取之間排序不穩定，
  // 同一個rank在不同次抓取可能對應到不同的公司名稱，導致新舊兩筆都各自INSERT成功、沒有互相
  //覆蓋，COUNT()自然就會大於disclosure.holdings.length。VERIFIED全資料庫範圍：目前有757檔
  // 基金的MONEYDJ_PUBLIC_DISCLOSURE holdings存在同一(fund_id, filing_id, rank)重複列，不是
  // ACFH105單獨個案。
  //
  // 2026-11-29（使用者核准，上架前必修）: 寫入端的鍵結構已經修正（見上面兩個INSERT的
  // ON CONFLICT，改用(fund_id, source, filing_id, rank)），但這個新衝突目標需要一個對應的新
  // unique index才能生效（Postgres的ON CONFLICT必須對到實際存在的unique/exclusion constraint，
  // 否則會直接丟SQL錯誤）——這個新index、以及既有757檔重複列的備份/清理，都還在審查中的SQL
  // 提案檔裡，尚未執行。換句話說：**這份程式碼目前的ON CONFLICT子句要等SQL提案核准並執行建立
  // 新index之後才能正常運作**，部署順序是先跑SQL、再部署這份程式碼，不能反過來（SQL還沒跑就
  // 部署，MoneyDJ寫入會整批失敗）。
  const results: Array<{ fundId: string; rowsPersisted: number; isNewMonth: boolean; readbackOk: boolean }> = [];
  for (const item of items) {
    const filingId = filingIdByFund.get(item.fundId)!;
    const readback = await prisma.$queryRawUnsafe<Array<{ rows: number }>>(
      `SELECT COUNT(*)::int AS rows FROM holdings WHERE fund_id = $1 AND source = $2 AND filing_id = $3`,
      item.fundId,
      MONEYDJ_SOURCE,
      filingId,
    );
    const rowsPersisted = Number(readback[0]?.rows ?? 0);
    const readbackOk = rowsPersisted === item.disclosure.holdings.length;
    const priorMax = priorMaxByFund.get(item.fundId) ?? null;
    const isNewMonth = !priorMax || item.disclosure.date > priorMax;
    results.push({ fundId: item.fundId, rowsPersisted, isNewMonth, readbackOk });
  }
  return results;
}

/**
 * Persist a MoneydjHoldingsNameOnlyError's holding names into the dedicated fund_holdings_name_only
 * table — never into `holdings` (weight is NOT NULL there; this data has no weight at all, by
 * design, not by omission). Idempotent upsert on (fund_id, as_of_date, source, holding_name), same
 * "re-run the same month rewrites in place" semantics as persistMoneydjDisclosure.
 */
export async function persistNameOnlyHoldings(
  prisma: PrismaClient,
  input: { fundId: string; moneydjCode: string; date: string; names: string[] },
): Promise<{ rowsPersisted: number }> {
  const { fundId, date, names } = input;
  // 2026-10-21（使用者核准）: VERIFIED live -- every one of the 35 "MONEYDJ_PARSE_FAILED" codes the
  // health report flagged today was actually this same Postgres 42804 error ("column \"id\" is of
  // type uuid but expression is of type text"), not a parser bug at all. $executeRawUnsafe's $1
  // binds a JS string (globalThis.crypto.randomUUID()) with no cast against a uuid column, so EVERY
  // name-only disclosure (the 2nd of the three known page shapes, already correctly recognized and
  // routed here by MoneydjHoldingsNameOnlyError) failed to persist and fell through to the generic
  // failure bucket. Generating the id with gen_random_uuid() server-side avoids the type mismatch
  // entirely.
  // 2026-11-06（88134594I等5檔MONEYDJ_PARSE_FAILED根因修正，使用者核准定案）: 原本ON CONFLICT
  // 用(fund_id, as_of_date, source, holding_name)——這個頁面格式常見「不同標的被MoneyDJ截斷成
  // 同一個名稱字串」（例如同一基金同一天兩筆不同到期年份的債券都截斷成同一字串），導致後面那筆
  // 直接UPDATE蓋掉前面那筆，實際寫入筆數少於names.length，觸發下面的readback檢查失敗。這裡沒有
  // ISIN/到期日/票面利率可用（這個頁面格式只有名稱和清單順序），改用rank（來源頁面本來就有的揭露
  // 順序，見下面prisma schema同一次修正）當唯一鍵的一部分，讓同一天同一基金的每個名次各自一列，
  // 不會因為兩個不同標的恰好同名而互相覆蓋。
  await prisma.$transaction(
    async (tx) => {
      for (const [index, name] of names.entries()) {
        await tx.$executeRawUnsafe(
          `INSERT INTO fund_holdings_name_only (id, fund_id, holding_name, rank, as_of_date, source, created_at, updated_at)
           VALUES (gen_random_uuid(), $1, $2, $3, $4::date, $5, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
           ON CONFLICT (fund_id, as_of_date, source, rank)
           DO UPDATE SET holding_name = EXCLUDED.holding_name, updated_at = CURRENT_TIMESTAMP`,
          fundId,
          name,
          index + 1,
          date,
          MONEYDJ_SOURCE,
        );
      }
    },
    { maxWait: 10_000, timeout: 20_000 }, // 2026-10-31（使用者核准，MoneyDJ卡死保護）: 60秒降到20秒
  );
  const readback = await prisma.$queryRawUnsafe<Array<{ rows: number }>>(
    `SELECT COUNT(*)::int AS rows FROM fund_holdings_name_only WHERE fund_id = $1 AND as_of_date = $2::date AND source = $3`,
    fundId,
    date,
    MONEYDJ_SOURCE,
  );
  const rowsPersisted = Number(readback[0]?.rows ?? 0);
  if (rowsPersisted !== names.length) throw new Error("MONEYDJ_NAME_ONLY_READBACK_FAILED");
  return { rowsPersisted };
}
