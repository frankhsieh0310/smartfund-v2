// Global (official issuer) ETF holdings — fetch + persist.
//
// Minimal reusable extraction of scripts/data/etf-holdings/run-ishares-holdings.ts (a CLI main()
// bound to argv, local Prisma, and runtime/*.json staging). The iShares latest-holdings.csv URL
// set, the CSV parser, the `securities` match, and the `holdings` (asset_type='ETF') write —
// DELETE-and-replace keyed on (etf_id, as_of_date) — are reproduced verbatim. KEEP IN SYNC.
//
// BlackRock and iShares are one issuer sharing the iShares latest-holdings.csv feed; the production
// source string on the `holdings` table is BLACKROCK_OFFICIAL_CSV for the whole feed. The
// etf_holding_snapshots path in the CLI never landed data for this source (migration-gated), so the
// cloud worker writes only to `holdings` — the path that is actually live in production.

import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import type { PrismaClient } from "@prisma/client";

export const ISHARES_HOLDINGS_SOURCE = "BLACKROCK_OFFICIAL_CSV";
export const ISHARES_WEIGHT_METHOD = "ISSUER_REPORTED";
export const GLOBAL_ETF_PROVIDERS = ["ISHARES", "BLACKROCK", "ALL"] as const;
export type GlobalEtfProvider = (typeof GLOBAL_ETF_PROVIDERS)[number];

export type IsharesProduct = { code: string; sourceUrl: string };

export class GlobalEtfHttpError extends Error {
  readonly httpStatus: number;
  constructor(httpStatus: number) {
    super(`GLOBAL_ETF_HTTP_${httpStatus}`);
    this.name = "GlobalEtfHttpError";
    this.httpStatus = httpStatus;
  }
}

// ---- iShares product universe: config file + the proven representative cohort ----
let cachedProducts: IsharesProduct[] | null = null;
export function getIsharesUniverse(): IsharesProduct[] {
  if (cachedProducts) return cachedProducts;
  const representative: IsharesProduct[] = [
    { code: "IVV", sourceUrl: "https://www.ishares.com/us/products/239726/ishares-core-s-p-500-etf/latest-holdings.csv" },
    { code: "IWM", sourceUrl: "https://www.ishares.com/us/products/239710/ishares-russell-2000-etf/latest-holdings.csv" },
  ];
  let configured: IsharesProduct[] = [];
  try {
    const registry = JSON.parse(
      readFileSync(path.join(process.cwd(), "config", "ishares-bond-etf-products.json"), "utf8"),
    );
    if (Array.isArray(registry.products)) {
      configured = registry.products
        .filter((p: unknown): p is IsharesProduct => Boolean((p as IsharesProduct)?.code && (p as IsharesProduct)?.sourceUrl))
        .map((p: IsharesProduct) => ({ code: String(p.code).toUpperCase(), sourceUrl: p.sourceUrl }));
    }
  } catch {
    /* config optional */
  }
  const byCode = new Map<string, IsharesProduct>();
  for (const p of [...representative, ...configured]) byCode.set(p.code.toUpperCase(), { ...p, code: p.code.toUpperCase() });
  cachedProducts = [...byCode.values()];
  return cachedProducts;
}

// ---- CSV parse (verbatim from run-ishares-holdings.ts) ----
function parseCsvRow(line: string): string[] {
  const cells: string[] = [];
  const expression = /(?:^|,)("(?:[^"]|"")*"|[^,]*)/g;
  let match: RegExpExecArray | null;
  while ((match = expression.exec(line))) cells.push(match[1].startsWith('"') ? match[1].slice(1, -1).replaceAll('""', '"') : match[1]);
  return cells;
}
const numeric = (value: string | undefined): number | null => {
  const cleaned = (value ?? "").replaceAll(",", "").replaceAll("%", "").trim();
  return cleaned && cleaned !== "-" && Number.isFinite(Number(cleaned)) ? Number(cleaned) : null;
};
/** The CSV's own "Maturity" column is "Mon DD, YYYY" (e.g. "Aug 05, 2027") -- VERIFIED live
 * 2026-10-16 against a real iShares bond-fund CSV. Returns null rather than guessing on any other
 * shape (never silently misparses a date). */
const maturityDate = (value: string | undefined): string | null => {
  const trimmed = (value ?? "").trim();
  if (!trimmed || trimmed === "-") return null;
  const parsed = new Date(`${trimmed} 12:00:00 UTC`);
  return Number.isFinite(parsed.getTime()) ? parsed.toISOString().slice(0, 10) : null;
};
const holdingType = (assetClass: string, name: string): string => {
  const value = `${assetClass} ${name}`.toUpperCase();
  if (/CASH|CURRENCY|MONEY MARKET/.test(value)) return "CASH";
  if (/BOND|FIXED INCOME|TREASURY|NOTE/.test(value)) return "BOND";
  if (/FUTURE/.test(value)) return "FUTURE";
  if (/OPTION/.test(value)) return "OPTION";
  if (/SWAP/.test(value)) return "SWAP";
  if (/FORWARD/.test(value)) return "FX_FORWARD";
  if (/EQUITY|STOCK/.test(value)) return "EQUITY";
  return "OTHER";
};
const safeKey = (value: string): string => value.replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 120);

export type IsharesHoldingRow = {
  rank: number;
  holdingType: string;
  ticker: string | null;
  name: string;
  isin: string | null;
  cusip: string | null;
  sedol: string | null;
  sector: string | null;
  assetClass: string;
  weight: number | null;
  quantity: number | null;
  price: number | null;
  marketValue: number | null;
  notional: number | null;
  exchange: string | null;
  country: string | null;
  currency: string | null;
  /// From the source CSV's own "Coupon (%)" column when present (bond-holding rows on a bond-ETF
  /// CSV). NULL when the column is absent from this fund's CSV (equity-only funds) or blank/"-"
  /// for a given row (e.g. a zero-coupon instrument's own "0.00" is kept as 0, not coerced to null).
  couponPct: number | null;
  /// From the source CSV's own "Maturity" column, ISO yyyy-mm-dd. Never guessed when absent/unparseable.
  maturityDate: string | null;
};
export type IsharesHoldings = { code: string; sourceUrl: string; asOfIso: string; checksum: string; rows: IsharesHoldingRow[] };

export async function fetchIsharesHoldings(product: IsharesProduct): Promise<IsharesHoldings> {
  const response = await fetch(product.sourceUrl, {
    redirect: "follow",
    headers: { "user-agent": "SmartFund-ETF-Holdings/2.1", accept: "text/csv,text/plain;q=0.9,*/*;q=0.1" },
    signal: AbortSignal.timeout(30_000),
  });
  if (response.status === 403 || response.status === 429) throw new GlobalEtfHttpError(response.status);
  if (!response.ok) throw new Error(`GLOBAL_ETF_HTTP_${response.status}`);
  const body = Buffer.from(await response.arrayBuffer());
  const checksum = createHash("sha256").update(body).digest("hex");
  const text = body.toString("utf8").replace(/^﻿/, "");
  // 2026-12-20（第二十輪項目二，VERIFIED，掃全部152檔iShares基金時發現，不是只有IVV）: 原本要求
  // 完全比對"iShares "（iShares後面直接接半形空格），但iBonds系列（IBDV/IBHJ/IBGC等共58檔，佔
  // 全部152檔的38%）官方CSV第一行是"iShares® iBonds®..."（iShares後面接的是註冊商標符號®，不是
  // 空格），完全比對不到，從ISHARES_NOT_CSV這關就被擋下，比表頭偵測問題更早、影響範圍更大。
  // 改成只要求開頭是"iShares"（不要求後面接的字元），這個檢查原本的用意是分辨「這是不是一份
  // iShares的CSV、不是錯誤頁面」，不應該連品牌字裡的®符號都卡。
  if (!text.startsWith("iShares")) throw new Error(`ISHARES_NOT_CSV:${product.code}`);
  const lines = text.split(/\r?\n/);
  const asOfRaw = parseCsvRow(lines.find((line) => line.startsWith("Fund Holdings as of,")) ?? "")[1];
  // 2026-12-20（第二十輪項目二，VERIFIED修正IVV靜默失敗）: 原本用固定前綴字串比對表頭列
  // （"Ticker,Name,Sector,Asset Class," 或 "Name,Sector,Asset Class,"），IVV官方CSV在Name跟
  // Sector中間多了一欄「Type」就完全比對不到，headerIndex永遠是-1，每天靜默丟ISHARES_CSV_INVALID
  // （根因：lib/cloud-ingestion/globalEtfHoldings.ts這份是美股/全球iShares的正確adapter，不要
  // 跟lib/etf-holdings-engine/adapters/blackrock.ts搞混——那份是台股專用，PRODUCT_ID_MAP只有4檔
  // 台股代號）。改成依欄位名稱找欄位位置：只要求表頭列第一欄是Ticker或Name、且確實包含Name/
  // Sector/Asset Class這三個欄位名稱（用parseCsvRow切欄位比對，不是子字串比對，避免"Asset Class"
  // 誤比對到其他欄位名稱裡剛好含這幾個字的情況），中間或後面不管多幾欄都不影響——下面column()
  // 本來就是依欄位名稱動態找位置，不是依固定欄位序號，所以這裡修好之後其餘解析邏輯不用改。
  const headerIndex = lines.findIndex((line) => {
    if (!line.startsWith("Ticker,") && !line.startsWith("Name,")) return false;
    const cols = parseCsvRow(line);
    return cols.includes("Name") && cols.includes("Sector") && cols.includes("Asset Class");
  });
  if (!asOfRaw || headerIndex < 0) throw new Error("ISHARES_CSV_INVALID");
  const asOfIso = new Date(`${asOfRaw} 12:00:00 UTC`).toISOString().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(asOfIso)) throw new Error("ISHARES_CSV_ASOF_UNPARSEABLE");
  const header = parseCsvRow(lines[headerIndex]);
  const column = (name: string) => header.indexOf(name);
  const sourceRows = lines
    .slice(headerIndex + 1)
    .filter(Boolean)
    .map(parseCsvRow)
    .filter((row) => row.length >= header.length && Boolean(row[column("Name")] || row[column("Ticker")]));
  const rows: IsharesHoldingRow[] = sourceRows.map((row, rank) => {
    const ticker = row[column("Ticker")] || null;
    const name = row[column("Name")] || ticker || "UNKNOWN HOLDING";
    const assetClass = row[column("Asset Class")] || "Other";
    return {
      rank: rank + 1,
      holdingType: holdingType(assetClass, name),
      ticker,
      name,
      isin: column("ISIN") >= 0 ? row[column("ISIN")] || null : null,
      cusip: column("CUSIP") >= 0 ? row[column("CUSIP")] || null : null,
      sedol: column("SEDOL") >= 0 ? row[column("SEDOL")] || null : null,
      sector: row[column("Sector")] || null,
      assetClass,
      // 2026-12-20（第二十輪項目二）：IVV的CSV沒有「Weight (%)」欄位，改用「Market Weight」
      // （跟Notional Weight相比，Market Weight才是扣除現金/其他非市值部位後的淨市值權重，口徑
      // 跟其他基金的「Weight (%)」一致），兩個欄位名稱都查不到時才是真的沒有權重資料。
      weight: numeric(row[column("Weight (%)")]) ?? numeric(row[column("Market Weight")]),
      quantity: numeric(row[column("Quantity")]) ?? numeric(row[column("Par Value")]),
      price: numeric(row[column("Price")]),
      marketValue: numeric(row[column("Market Value")]),
      notional: numeric(row[column("Notional Value")]),
      exchange: row[column("Exchange")] || null,
      country: row[column("Location")] || null,
      currency: row[column("Currency")] || row[column("Market Currency")] || null,
      couponPct: column("Coupon (%)") >= 0 ? numeric(row[column("Coupon (%)")]) : null,
      maturityDate: column("Maturity") >= 0 ? maturityDate(row[column("Maturity")]) : null,
    };
  });
  if (!rows.length) throw new Error("ISHARES_CSV_NO_ROWS");
  return { code: product.code, sourceUrl: product.sourceUrl, asOfIso, checksum, rows };
}

/**
 * Persist into `holdings` (asset_type='ETF') for one ETF + as-of date, exactly as
 * run-ishares-holdings.ts does: DELETE the (etf_id, as_of_date) slice then re-INSERT. This is
 * inherently semantic-date idempotent — a re-run for the same date yields the same row count and
 * never accumulates. Older-dated slices are left intact (point-in-time history). Read-back verified.
 * Security mapping is best-effort (exact isin/cusip/sedol, or ticker+exchange with a single match);
 * a mapping miss leaves security_id NULL and never fails the ETF.
 */
export async function persistIsharesHoldings(
  prisma: PrismaClient,
  input: { etfId: string; assetId: string | null; data: IsharesHoldings },
): Promise<{ written: number; matched: number; unmatched: number }> {
  const { etfId, assetId, data } = input;
  const reportDate = `${data.asOfIso}`;

  const tickers = [...new Set(data.rows.flatMap((r) => (r.ticker ? [r.ticker.toUpperCase()] : [])))];
  const isins = data.rows.flatMap((r) => (r.isin ? [r.isin] : []));
  const cusips = data.rows.flatMap((r) => (r.cusip ? [r.cusip] : []));
  const sedols = data.rows.flatMap((r) => (r.sedol ? [r.sedol] : []));
  const candidates =
    tickers.length || isins.length || cusips.length || sedols.length
      ? await prisma.$queryRawUnsafe<
          Array<{ id: string; ticker: string | null; exchange: string | null; isin: string | null; cusip: string | null; sedol: string | null }>
        >(
          `SELECT id, ticker, exchange, isin, cusip, sedol FROM securities
            WHERE UPPER(ticker) = ANY($1::text[]) OR isin = ANY($2::text[]) OR cusip = ANY($3::text[]) OR sedol = ANY($4::text[])`,
          tickers,
          isins,
          cusips,
          sedols,
        )
      : [];

  let matched = 0;
  const records = data.rows.map((row) => {
    const hits = candidates.filter(
      (s) =>
        (row.isin && s.isin === row.isin) ||
        (row.cusip && s.cusip === row.cusip) ||
        (row.sedol && s.sedol === row.sedol) ||
        (row.ticker && row.exchange && s.ticker?.toUpperCase() === row.ticker.toUpperCase() && s.exchange === row.exchange),
    );
    const security = hits.length === 1 ? hits[0] : null;
    if (security) matched++;
    return {
      id: randomUUID(),
      rank: row.rank,
      holding_name: row.name,
      holding_code: row.ticker,
      ticker: row.ticker,
      isin: row.isin,
      cusip: row.cusip,
      coupon_rate: row.couponPct,
      maturity_date: row.maturityDate,
      weight: row.weight ?? 0,
      sector: row.sector,
      country: row.country,
      asset_id: assetId,
      security_id: security?.id ?? null,
      shares: row.quantity,
      market_value: row.marketValue,
      currency: row.currency,
      source: ISHARES_HOLDINGS_SOURCE,
      source_record_id: `${data.code}:${data.asOfIso}:${row.rank}:${safeKey(row.ticker || row.name)}`,
      weight_method: ISHARES_WEIGHT_METHOD,
    };
  });

  // 2026-12-21 VERIFIED（第二十一輪項目五）：AGG/USIG/MBB/IUSB/IAGG 這5檔是持股筆數上萬筆的
  // 債券指數ETF（AGG 13491筆、IUSB 18348筆），單一交易內的jsonb_to_recordset大量INSERT執行
  // 時間超過Prisma $transaction預設5秒逾時，production_scheduler_runs實際記錄到的錯誤原文：
  // "PrismaClientKnownRequestError: Transaction API error: Transaction already closed:
  // Could not perform operation."——股票類ETF通常只有幾百筆持股，這個預設逾時夠用，從沒踩到。
  // 加大timeout（maxWait等待取得連線的時間不受影響，不需要調）。
  await prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(
      `DELETE FROM holdings WHERE etf_id = $1 AND as_of_date = $2::date AND asset_type = 'ETF' AND source = $3`,
      etfId,
      reportDate,
      ISHARES_HOLDINGS_SOURCE,
    );
    await tx.$executeRawUnsafe(
      `INSERT INTO holdings
         (id, asset_type, etf_id, as_of_date, rank, holding_name, holding_code, ticker, isin, cusip, coupon_rate, maturity_date, weight,
          sector, country, asset_id, security_id, shares, market_value, currency, source, source_record_id, weight_method, created_at)
       SELECT x.id, 'ETF', $1, $2::date, x.rank, x.holding_name, x.holding_code, x.ticker, x.isin, x.cusip, x.coupon_rate, x.maturity_date::date, x.weight,
              x.sector, x.country, x.asset_id, x.security_id, x.shares, x.market_value, x.currency, x.source, x.source_record_id, x.weight_method, NOW()
       FROM jsonb_to_recordset($3::jsonb) AS x(
         id text, rank int, holding_name text, holding_code text, ticker text, isin text, cusip text, coupon_rate numeric, maturity_date text, weight numeric,
         sector text, country text, asset_id text, security_id text, shares numeric, market_value numeric, currency text,
         source text, source_record_id text, weight_method text)`,
      etfId,
      reportDate,
      JSON.stringify(records),
    );
  }, { timeout: 30_000 });

  const readBack = await prisma.$queryRawUnsafe<Array<{ count: bigint }>>(
    `SELECT COUNT(*)::bigint count FROM holdings WHERE etf_id = $1 AND as_of_date = $2::date AND asset_type = 'ETF' AND source = $3`,
    etfId,
    reportDate,
    ISHARES_HOLDINGS_SOURCE,
  );
  const written = Number(readBack[0]?.count ?? 0);
  if (written !== data.rows.length) throw new Error(`ISHARES_READ_BACK_FAILED:${written}/${data.rows.length}`);
  return { written, matched, unmatched: data.rows.length - matched };
}
