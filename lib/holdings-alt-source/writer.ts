// Writes into the EXISTING `holdings` table (no DDL), same conflict key convention as
// moneydjFundDisclosure.ts: (fund_id, source, filing_id, source_record_id). A distinct `source` value
// per provider means this never collides with or overwrites MoneyDJ-sourced rows for the same fund --
// both can coexist, which is the point (compare before cutting over).
//
// 2026-11-17（效能修復, Fix 1）: 原本每次呼叫都不先比對 as_of_date 就直接送 INSERT ... ON CONFLICT
// DO UPDATE，即使來源揭露日期跟資料庫裡已有的完全一樣（也就是這個月的揭露早就寫過、這次只是重新
// 檢查來源沒有新東西），仍然會對 holdings 表送出寫入語句，觸發 reverse_insert/reverse_update
// AFTER STATEMENT trigger 整條鏈（enqueue_reverse_products -> reverse_refresh_queue ->
// flush_reverse_products -> refresh_reverse_products，全庫最貴的查詢，平均 36.9 秒/次）。
// moneydjFundDisclosure.ts（cloud-fund-holdings 用）、moneydjEtfHoldings.ts / globalEtfHoldings.ts
// （cloud-moneydj-etf / cloud-global-etf-holdings 用）在呼叫端都已經有「來源日期沒變就不呼叫寫入」
// 的 no_change 短路（2026-11-05 使用者核准定案），這裡補上同一種保護：寫入前先查這檔基金在這個
// source 下已經存在的最新 as_of_date，日期相同就整個跳過（不送任何 INSERT/UPSERT），回報
// skippedNoOp=true 讓呼叫端可以計數。目前 HOLDINGS_ALT_SOURCE_WRITE 還是 shadow 模式（未核准開寫），
// 所以這個保護現在還沒有實際省到正式環境的負載，是為了避免日後開寫之後重演同一種浪費。
import type { YahooFundHoldings } from "./yahooOffshoreHoldings";

export type QueryFn = (sql: string, params: any[]) => Promise<any[]>;

export async function writeYahooOffshoreHoldings(
  query: QueryFn,
  source: string,
  input: { fundId: string; yahooFundId: string; holdings: YahooFundHoldings },
  writeEnabled: boolean,
): Promise<{ written: number; skippedNoOp: boolean }> {
  if (!writeEnabled) return { written: 0, skippedNoOp: false };
  const { fundId, yahooFundId, holdings } = input;
  const asOfDate = holdings.asOfDate ?? new Date().toISOString().slice(0, 10);
  const filingId = `yahoo:${yahooFundId.toLowerCase()}:${asOfDate}`;

  // 業務欄位（as_of_date）比對 -- 跟既有資料庫裡這檔基金、這個 source 下已經存在的最新揭露日期
  // 完全相同，代表來源沒有新揭露，整批 holdings 內容必然跟上次寫入的一樣（filing_id 以 asOfDate
  // 組成，相同日期就是同一份 filing），不需要也不應該重新送出 INSERT/UPSERT。
  const existing = await query(
    `SELECT MAX(as_of_date) AS max_date FROM holdings WHERE fund_id = $1 AND source = $2`,
    [fundId, source],
  );
  const existingMaxDate: string | null = existing[0]?.max_date
    ? new Date(existing[0].max_date).toISOString().slice(0, 10)
    : null;
  if (existingMaxDate === asOfDate) {
    return { written: 0, skippedNoOp: true };
  }

  let written = 0;
  for (const h of holdings.holdings) {
    const sourceRecordId = `${asOfDate}:${h.rank}:${h.securityName}`;
    const rows = await query(
      `INSERT INTO holdings
         (id, asset_type, fund_id, as_of_date, rank, holding_name, holding_code,
          weight, source, source_record_id, filing_id, weight_method, created_at)
       VALUES (gen_random_uuid()::text, 'FUND', $1, $2::date, $3, $4, $5, $6, $7, $8, $9, 'TOP_N_DISCLOSED', CURRENT_TIMESTAMP)
       ON CONFLICT (fund_id, source, filing_id, source_record_id)
         WHERE fund_id IS NOT NULL AND source IS NOT NULL AND filing_id IS NOT NULL AND source_record_id IS NOT NULL
       DO UPDATE SET rank = EXCLUDED.rank, holding_name = EXCLUDED.holding_name, weight = EXCLUDED.weight
       RETURNING id`,
      [fundId, asOfDate, h.rank, h.securityName, h.ticker, h.weightPct, source, sourceRecordId, filingId],
    );
    written += rows.length;
  }
  return { written, skippedNoOp: false };
}
