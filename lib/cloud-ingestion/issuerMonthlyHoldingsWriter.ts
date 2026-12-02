// 投信官網月報持股 — 寫入開關、checkpoint、排程規則（2026-11-03使用者核准）。
//
// 新鮮度判斷延續CLAUDE.md一貫原則：不猜「今天是不是第10個營業日」，改用「官網自己回報的
// 資料月份」跟我們資料庫目前這檔基金ISSUER_OFFICIAL_MONTHLY來源的最新月份比較——官網還沒公布
// 新一個月的資料時，fetch回來的dataMonth跟我們已有的一樣，直接跳過寫入（視同「官網還沒更新，
// 不算異常」）；一旦官網真的更新了，下次排程自然抓到新月份並寫入。cheap pre-check（看DB）能
// 避免「官網還沒更新」時也浪費一次Puppeteer渲染。
//
// 429/403：IssuerSiteBlockedError整個issuer這次呼叫就停（不再嘗試下一檔），checkpoint停在最後
// 一個成功的位置，下次排程從原地重試被擋的那一檔。
//
// 01:00-05:30台北不執行：沿用lib/sitca-nav-sync/monthlyDisclosureWriter.ts同一套算法。
//
// 多級別基金：同一個sourceId對應的fundIds（見issuerFundMappings.ts）全部一起寫入同一份持股
// （基金層級資料、所有share class共用）。
import { prisma } from "@/lib/prisma";
import { beginRun, finishRun, readCheckpoint, writeCheckpoint, type CheckpointRow, type BoundedDbOptions } from "@/lib/cloud-ingestion/runContext";
import {
  fetchYuantaMonthlyHoldings, fetchCathayMonthlyHoldings, fetchNomuraMonthlyHoldings,
  fetchCapitalMonthlyHoldings, fetchFubonMonthlyHoldings, fetchTaishinMonthlyHoldings,
  IssuerSiteBlockedError, type IssuerMonthlyHoldingsResult,
} from "@/lib/cloud-ingestion/issuerMonthlyHoldings";
import {
  YUANTA_FUND_MAPPINGS, CATHAY_FUND_MAPPINGS, NOMURA_FUND_MAPPINGS,
  CAPITAL_FUND_MAPPINGS, FUBON_FUND_MAPPINGS, TAISHIN_FUND_MAPPINGS, type IssuerFundMapping,
} from "@/lib/cloud-ingestion/issuerFundMappings";
import { targetMonthEndIso } from "@/lib/cloud-ingestion/fundHoldings";
import { isContaminatedAgainstExisting, type FundBatch } from "@/lib/cloud-ingestion/crossFundContaminationGuard";

export type SupportedIssuer = "Yuanta" | "Cathay" | "Nomura" | "Capital" | "Fubon" | "Taishin";

export function isIssuerMonthlyHoldingsWriteEnabled(): boolean {
  return process.env.ISSUER_MONTHLY_HOLDINGS_WRITE?.trim() === "on";
}

function isWithinForbiddenTaipeiWindow(now: Date): boolean {
  const taipeiMinutes = (now.getUTCHours() * 60 + now.getUTCMinutes() + 8 * 60) % (24 * 60);
  return taipeiMinutes >= 60 && taipeiMinutes < 330; // 01:00-05:30
}

function sourceNameFor(issuer: SupportedIssuer): string {
  return `${issuer.toUpperCase()}_OFFICIAL_MONTHLY`;
}

function mappingsFor(issuer: SupportedIssuer): IssuerFundMapping[] {
  if (issuer === "Yuanta") return YUANTA_FUND_MAPPINGS;
  if (issuer === "Cathay") return CATHAY_FUND_MAPPINGS;
  if (issuer === "Capital") return CAPITAL_FUND_MAPPINGS;
  if (issuer === "Fubon") return FUBON_FUND_MAPPINGS;
  if (issuer === "Taishin") return TAISHIN_FUND_MAPPINGS;
  return NOMURA_FUND_MAPPINGS;
}

async function fetchHoldings(issuer: SupportedIssuer, sourceId: string): Promise<IssuerMonthlyHoldingsResult> {
  if (issuer === "Yuanta") return fetchYuantaMonthlyHoldings(sourceId);
  if (issuer === "Cathay") return fetchCathayMonthlyHoldings(sourceId);
  if (issuer === "Capital") return fetchCapitalMonthlyHoldings(sourceId);
  if (issuer === "Fubon") return fetchFubonMonthlyHoldings(sourceId);
  if (issuer === "Taishin") return fetchTaishinMonthlyHoldings(sourceId);
  const [groupId, gradeId] = sourceId.split("::");
  return fetchNomuraMonthlyHoldings(groupId, gradeId);
}

function lastDayOfMonth(dataMonth: string): string {
  // dataMonth是"YYYY/MM"，照既有holdings表的慣例（VERIFIED MONEYDJ_PUBLIC_DISCLOSURE現有資料
  // 用as_of_date=該月最後一天，例如"2026-09-30"），不是自己發明新格式。
  const [y, m] = dataMonth.split("/").map(Number);
  const d = new Date(Date.UTC(y, m, 0));
  return d.toISOString().slice(0, 10);
}

const CHECKPOINT_BOUND: BoundedDbOptions = { maxWaitMs: 5_000, statementTimeoutMs: 10_000, timeoutMs: 15_000 };
const REQUEST_SPACING_MS = 2_500; // 請求之間的間隔

// 2026-12-02（VERIFIED bug fix，不是新規則）：CROSS_FUND_CONTAMINATION防呆原本只排除同一個
// sourceId自己的m.fundIds，但多級別基金的「不同級別」在issuerFundMappings.ts裡是不同的
// sourceId、各自map到不同的fund.id——同一個issuer的其他「兄弟級別」寫過的持股本來就該跟現在
// 這個級別完全一樣（同一個基金、同一份持股，只是計價幣別/配息方式不同），卻被誤判成「別的、
// 不相關的基金」而擋下。國泰投信191檔基金裡有31組多級別基金家族（例如"國泰國泰基金"7個級
// 別），這是Cathay這支排程幾乎每次都CROSS_FUND_CONTAMINATION失敗的根因。
// 修法：排除名單從「這個sourceId自己的fundIds」擴大成「基金名稱去掉結尾揭露文字跟最後一個
// "-"之後的級別代號後相同」的所有fund.id（即同一基金家族的所有級別）。VERIFIED：原本想用
// funds.company篩同一家投信再分組，但國泰投信的「I」機構級別（例如"國泰國泰基金-新台幣I"）
// company欄位是空字串、不是"國泰投信"，company篩選法會漏掉這些級別，所以改成直接用issuer自己
// mappings裡已知的基金家族基底名稱去全funds表比對，不依賴company欄位。
export function familyBaseName(name: string): string {
  const noDisclosure = name.replace(/\([^)]*\)\s*$/, "");
  const idx = noDisclosure.lastIndexOf("-");
  return (idx > 0 ? noDisclosure.slice(0, idx) : noDisclosure).trim();
}

async function buildFamilySiblingMap(mappings: IssuerFundMapping[]): Promise<Map<string, string[]>> {
  const allFundIds = [...new Set(mappings.flatMap((m) => m.fundIds))];
  const result = new Map<string, string[]>();
  if (allFundIds.length === 0) return result;
  const ownRows = await prisma.$queryRawUnsafe<{ id: string; name: string }[]>(
    `SELECT id, name FROM funds WHERE id = ANY($1::text[])`,
    allFundIds,
  );
  const knownBases = [...new Set(ownRows.map((r) => familyBaseName(r.name)))];
  if (knownBases.length === 0) return result;
  // 用「去掉結尾揭露文字+最後一個"-"之後的級別代號」後的基底名稱，去funds表找出所有同家族的
  // fund.id——用SQL表達式重算一次同一套regexp_replace邏輯，確保跟JS端familyBaseName()結果一致。
  const familyFunds = await prisma.$queryRawUnsafe<{ id: string; name: string }[]>(
    `SELECT id, name FROM funds
     WHERE regexp_replace(regexp_replace(name, '\\([^)]*\\)\\s*$', ''), '-[^-]*$', '') = ANY($1::text[])`,
    knownBases,
  );
  const byBase = new Map<string, string[]>();
  for (const f of familyFunds) {
    const base = familyBaseName(f.name);
    if (!byBase.has(base)) byBase.set(base, []);
    byBase.get(base)!.push(f.id);
  }
  for (const f of familyFunds) {
    result.set(f.id, byBase.get(familyBaseName(f.name))!);
  }
  return result;
}

function todayTaipeiKey(): string {
  return new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
}
function taipeiDateKey(iso: string | null): string | null {
  if (!iso) return null;
  return new Date(new Date(iso).getTime() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

export type IssuerMonthlyHoldingsRunResult = {
  ok: boolean;
  issuer: SupportedIssuer;
  skipped: boolean;
  reason?: string;
  universeCount: number;
  processed: number;
  alreadyCurrent: number;
  written: number;
  failed: number;
  blocked: boolean;
  failedDetail: Array<{ sourceId: string; error: string }>;
  reachedEnd: boolean;
};

export async function runIssuerMonthlyHoldings(
  issuer: SupportedIssuer,
  deadlineAt: number,
): Promise<IssuerMonthlyHoldingsRunResult> {
  const now = new Date();
  if (isWithinForbiddenTaipeiWindow(now)) {
    return {
      ok: true, issuer, skipped: true, reason: "OUTSIDE_ALLOWED_WINDOW (台北01:00-05:30不執行)",
      universeCount: 0, processed: 0, alreadyCurrent: 0, written: 0, failed: 0, blocked: false, failedDetail: [], reachedEnd: false,
    };
  }
  const mappings = mappingsFor(issuer);
  if (mappings.length === 0) {
    return {
      ok: true, issuer, skipped: true, reason: "NO_FUND_MAPPING_YET",
      universeCount: 0, processed: 0, alreadyCurrent: 0, written: 0, failed: 0, blocked: false, failedDetail: [], reachedEnd: false,
    };
  }

  const writeEnabled = isIssuerMonthlyHoldingsWriteEnabled();
  const source = sourceNameFor(issuer);
  const JOB = `ISSUER_MONTHLY_HOLDINGS:${issuer}`;
  const checkpointKey = `issuer-monthly-holdings:${issuer.toLowerCase()}`;

  const storedCheckpoint = await readCheckpoint(checkpointKey, CHECKPOINT_BOUND);
  const isFromToday = taipeiDateKey(storedCheckpoint?.updatedAt ?? null) === todayTaipeiKey();
  const effectiveCheckpoint: CheckpointRow | null = isFromToday ? storedCheckpoint : null;
  const startIndex = effectiveCheckpoint?.lastSymbol
    ? mappings.findIndex((m) => m.sourceId === effectiveCheckpoint.lastSymbol) + 1
    : 0;

  const runKey = `${JOB}:${todayTaipeiKey()}:starting-at-${Math.max(startIndex, 0)}`;
  const { runId, skipped } = await beginRun({
    jobName: JOB, provider: issuer, runKey, universeCount: mappings.length,
    batchSize: mappings.length - Math.max(startIndex, 0), checkpointBefore: effectiveCheckpoint,
  }, CHECKPOINT_BOUND);
  if (skipped) {
    return {
      ok: true, issuer, skipped: true, reason: "run_key already present (double trigger)",
      universeCount: mappings.length, processed: 0, alreadyCurrent: 0, written: 0, failed: 0, blocked: false, failedDetail: [], reachedEnd: false,
    };
  }

  const startedMs = Date.now();
  let processed = 0, alreadyCurrent = 0, written = 0, failedCount = 0;
  let blocked = false;
  const failedDetail: Array<{ sourceId: string; error: string }> = [];
  let lastSuccessSourceId: string | null = effectiveCheckpoint?.lastSymbol ?? null;
  let index = Math.max(startIndex, 0);
  const familySiblingMap = await buildFamilySiblingMap(mappings);

  for (; index < mappings.length; index++) {
    if (Date.now() >= deadlineAt) break;
    const m = mappings[index];
    processed++;

    // Cheap pre-check: skip the fetch entirely if we already have THIS calendar month's data for
    // this source on the representative fund (fund-level data, so checking one member fund id
    // suffices — all share classes of the same group are always written together).
    const repFundId = m.fundIds[0];
    const existing = await prisma.$queryRawUnsafe<{ as_of_date: string }[]>(
      `SELECT as_of_date::text FROM holdings WHERE fund_id = $1 AND source = $2 ORDER BY as_of_date DESC LIMIT 1`,
      repFundId, source,
    );
    // 2026-11-05 VERIFIED（修正bug，不是改規則）: 原本比對「existing是不是這個月(currentYearMonth)」
    // ——但月報目標本來就是「上個月底」，不是「這個月」，11月初我們最多也只拿得到10月底資料，所以
    // 這個pre-check幾乎永遠判定false、從來沒真的擋下任何重抓；就算當月真的抓到了上個月底的資料，
    // 下一次整點呼叫(currentYearMonth還是同一個November)比對「資料日期是不是以November開頭」仍然
    // 是false，照樣會再重抓一次——這才是ISSUER_MONTHLY_HOLDINGS被打太多次的真正根因，跟
    // cloud-fund-holdings(MoneyDJ)那次是同一類bug。改成直接跟targetMonthEndIso()（跟MoneyDJ節流
    // 用同一個函式、同一套「上個月底」定義）比較：已經有≥上個月底的資料，才真的跳過重抓。
    const targetMonthEnd = targetMonthEndIso();
    if (existing[0]?.as_of_date && existing[0].as_of_date >= targetMonthEnd) {
      alreadyCurrent++;
      lastSuccessSourceId = m.sourceId;
      await writeCheckpoint(JOB, checkpointKey, runId, {
        lastSymbol: lastSuccessSourceId, processed, succeeded: alreadyCurrent + written, failed: failedCount,
      }, CHECKPOINT_BOUND);
      continue;
    }

    try {
      const result = await fetchHoldings(issuer, m.sourceId);
      const asOfDate = lastDayOfMonth(result.dataMonth);
      // 如果官網這次回來的月份其實跟DB裡已有的一樣新（例如上面pre-check剛好卡在月份邊界的race），
      // 一樣不寫入——避免重複寫一樣的月份。
      const alreadyHasThisMonth = existing[0]?.as_of_date === asOfDate;
      // 2026-11-10（使用者核准定案，第3項防呆，2026-11-09事故：10個*_OFFICIAL_MONTHLY來源的
      // 歷史髒資料把同一份持股誤標到許多不相關基金上——這6家有程式維護的投信目前驗證過都是乾淨
      // 的，這道檢查是預防未來再出現同一種失誤，不是修正現有bug）: 寫入前比對「同一個來源、同一
      // 天，別的基金（不是這個mapping自己的share class）已經寫過的持股清單」，完全相同就代表這批
      // 資料很可能被誤標到別的基金了，不寫入、記錄下來，不讓錯誤資料進holdings表。
      let contaminated = false;
      if (!alreadyHasThisMonth && writeEnabled) {
        const excludeFundIds = [...new Set([...m.fundIds, ...m.fundIds.flatMap((id) => familySiblingMap.get(id) ?? [])])];
        const otherFundsRows = await prisma.$queryRawUnsafe<{ fund_id: string; holding_name: string; weight: string }[]>(
          `SELECT fund_id, holding_name, weight::text FROM holdings
           WHERE source = $1 AND as_of_date = $2::date AND asset_type = 'FUND' AND fund_id <> ALL($3::text[])`,
          source, asOfDate, excludeFundIds,
        );
        const otherBatches = new Map<string, FundBatch>();
        for (const r of otherFundsRows) {
          const batch = otherBatches.get(r.fund_id) ?? { fundId: r.fund_id, portfolioKey: r.fund_id, holdings: [] };
          (batch.holdings as { name: string; weight: number }[]).push({ name: r.holding_name, weight: Number(r.weight) });
          otherBatches.set(r.fund_id, batch);
        }
        const incoming: FundBatch = {
          fundId: m.sourceId, portfolioKey: m.sourceId,
          holdings: result.holdings.map((h) => ({ name: h.name, weight: h.weight })),
        };
        contaminated = isContaminatedAgainstExisting(incoming, [...otherBatches.values()]);
      }
      if (contaminated) {
        failedDetail.push({ sourceId: m.sourceId, error: "CROSS_FUND_CONTAMINATION: identical holdings list already written for a different, unrelated fund under the same source+date; skipped, not written" });
        failedCount++;
        // 不更新lastSuccessSourceId、不寫checkpoint——跟下面catch區塊「其他錯誤」同一套邏輯，
        // 讓下次排程還會重試這一檔，不是永久卡住。
        if (index < mappings.length - 1 && Date.now() < deadlineAt) {
          await new Promise((r) => setTimeout(r, REQUEST_SPACING_MS));
        }
        continue;
      }
      if (!alreadyHasThisMonth && writeEnabled) {
        await prisma.$transaction(async (tx) => {
          for (const fundId of m.fundIds) {
            await tx.$executeRawUnsafe(`DELETE FROM holdings WHERE fund_id = $1 AND source = $2`, fundId, source);
            for (let rank = 0; rank < result.holdings.length; rank++) {
              const h = result.holdings[rank];
              // 2026-11-05 VERIFIED（修正ISSUER_MONTHLY_HOLDINGS_WRITE打開後6家投信100%寫入失敗）:
              // Postgres錯誤「column "as_of_date" is of type date but expression is of type text」——
              // $2用$executeRawUnsafe的參數化查詢傳進來的字串參數預設是text型別，INSERT的VALUES
              // 清單不會自動轉型，要明確加::date。
              // 2026-11-06 VERIFIED 第二個根因（上面那次修正沒抓到，production_scheduler_runs
              // 11/5 14:40-15:00這17家投信的執行紀錄仍然100%失敗）: holdings.id是NOT NULL、沒有
              // DB端default，這裡的INSERT欄位清單根本沒給id，每一筆都撞23502。比照同一個檔案
              // lib/cloud-ingestion/moneydjFundDisclosure.ts等既有holdings寫入程式碼一致的作法，
              // 用gen_random_uuid()由DB端產生。
              await tx.$executeRawUnsafe(
                `INSERT INTO holdings (id, fund_id, as_of_date, rank, holding_name, weight, source, asset_type, created_at)
                 VALUES (gen_random_uuid(), $1, $2::date, $3, $4, $5, $6, 'FUND', now())`,
                fundId, asOfDate, rank + 1, h.name, h.weight, source,
              );
            }
          }
        });
        written++;
      }
      lastSuccessSourceId = m.sourceId;
      await writeCheckpoint(JOB, checkpointKey, runId, {
        lastSymbol: lastSuccessSourceId, processed, succeeded: alreadyCurrent + written, failed: failedCount,
      }, CHECKPOINT_BOUND);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      failedDetail.push({ sourceId: m.sourceId, error: message.slice(0, 300) });
      failedCount++;
      if (e instanceof IssuerSiteBlockedError) {
        blocked = true;
        break; // 429/403：整個這次呼叫就停，不再嘗試下一檔
      }
      // 其他錯誤（例如單一基金頁面格式解析失敗）：記錄、跳過這一檔，繼續下一檔——不讓一檔的
      // 問題擋住其他79/37檔的進度。lastSuccessSourceId刻意不更新，checkpoint停在上一個成功
      // 的位置之前，下次排程仍會重試這一檔。
    }

    if (index < mappings.length - 1 && Date.now() < deadlineAt) {
      await new Promise((r) => setTimeout(r, REQUEST_SPACING_MS));
    }
  }

  const reachedEnd = !blocked && index >= mappings.length;
  if (reachedEnd) {
    await writeCheckpoint(JOB, checkpointKey, runId, {
      lastSymbol: null, processed, succeeded: alreadyCurrent + written, failed: failedCount,
    }, CHECKPOINT_BOUND);
  }

  await finishRun(runId, JOB, issuer, startedMs, {
    status: blocked ? "PARTIAL" : failedCount > 0 ? "PARTIAL" : "COMPLETED",
    attempted: processed, completed: alreadyCurrent + written, inserted: written, updated: 0, failed: failedCount,
    retryableFailures: 0, checkpointAfter: { lastSymbol: lastSuccessSourceId, processed, succeeded: alreadyCurrent + written, failed: failedCount, updatedAt: null },
    error: failedDetail.length ? `${failedDetail.length} failures; e.g. ${failedDetail[0]?.error}` : null,
    details: { issuer, write_enabled: writeEnabled, startIndex: Math.max(startIndex, 0), alreadyCurrent, written, blocked, reachedEnd },
  }, CHECKPOINT_BOUND);

  return {
    ok: !blocked, issuer, skipped: false, universeCount: mappings.length, processed, alreadyCurrent, written,
    failed: failedCount, blocked, failedDetail, reachedEnd,
  };
}
