// 2026-11-29（使用者核准，上架前必修，757檔重複列修正）: 驗證 lib/cloud-ingestion/
// moneydjFundDisclosure.ts 修正後的 ON CONFLICT(fund_id, source, filing_id, rank) 子句，在
// MoneyDJ頁面權重打平(tie)個股排序不穩定（同一個rank兩次抓取對到不同公司名稱/rawName）時，
// 不會再INSERT出重複列，而是正確UPDATE覆蓋。
//
// 用單一 pg.Client + CREATE TEMP TABLE 建一個跟真正 holdings 表同名、同樣會被這個session
// 的INSERT/SELECT語句看到的暫存表（pg_temp schema 在 search_path 排最前面，session內會遮蔽
// 真正的 holdings 表，連線關閉後自動整個丟棄）——完全不碰Production的holdings表本身，也不需要
// 等待SQL提案核准、不需要真的建立正式的unique index，就能用真實Postgres語意驗證這段SQL邏輯。
// 這裡直接貼修正後的INSERT...ON CONFLICT SQL原文（跟moneydjFundDisclosure.ts逐字一致），不是
// 重新發明一套簡化版，確保測的就是實際會部署的SQL。
import assert from "node:assert/strict";
import { Client } from "pg";

async function main() {
  const connectionString = process.env.DIRECT_URL ?? process.env.DATABASE_URL;
  if (!connectionString) throw new Error("DATABASE_URL/DIRECT_URL not set — run with --env-file");
  const client = new Client({ connectionString });
  await client.connect();
  try {
    // 只建暫存表需要的欄位子集，跟真正holdings表的型別一致。
    await client.query(`
      CREATE TEMP TABLE holdings (
        id uuid PRIMARY KEY,
        asset_type text NOT NULL,
        fund_id uuid,
        share_class_id uuid,
        as_of_date date,
        rank int NOT NULL,
        holding_name text NOT NULL,
        holding_code text,
        weight numeric(8,4) NOT NULL,
        security_id uuid,
        source text,
        source_record_id text,
        filing_id text,
        weight_method text,
        country text,
        created_at timestamptz DEFAULT now()
      )
    `);
    // 這就是本輪在moneydjFundDisclosure.ts加的新unique index（SQL提案裡要正式建立的那個）。
    await client.query(`
      CREATE UNIQUE INDEX holdings_fund_source_filing_rank_key_tmp
      ON holdings (fund_id, source, filing_id, rank)
      WHERE fund_id IS NOT NULL AND source IS NOT NULL AND filing_id IS NOT NULL
    `);

    const fundId = "11111111-1111-1111-1111-111111111111";
    const filingId = "moneydj:testcode:2026-10-31";
    const source = "MONEYDJ_PUBLIC_DISCLOSURE";

    const insertSql = `
      INSERT INTO holdings
        (id, asset_type, fund_id, share_class_id, as_of_date, rank, holding_name, holding_code,
         weight, security_id, source, source_record_id, filing_id, weight_method, country, created_at)
      VALUES (gen_random_uuid(), 'FUND', $1, $2, $3::date, $4, $5, NULL, $6, NULL, $7, $8, $9, $10, $11, CURRENT_TIMESTAMP)
      ON CONFLICT (fund_id, source, filing_id, rank) WHERE fund_id IS NOT NULL AND source IS NOT NULL AND filing_id IS NOT NULL
      DO UPDATE SET holding_name = EXCLUDED.holding_name, source_record_id = EXCLUDED.source_record_id,
                    weight = EXCLUDED.weight, weight_method = EXCLUDED.weight_method, country = EXCLUDED.country
    `;
    // gen_random_uuid()需要pgcrypto（大部分Supabase/production DB預設已裝），這裡先確保擴充套件
    // 存在，不然暫存表測試會因為函式不存在而失敗，跟真正production環境的落差無關。
    await client.query(`CREATE EXTENSION IF NOT EXISTS pgcrypto`);

    // 第一次抓取：rank=1對到"Alpha Corp"、rank=2對到"Beta Inc"（權重打平，MoneyDJ頁面上兩者同權重）。
    await client.query(insertSql, [fundId, null, "2026-10-31", 1, "Alpha Corp", 5, source, "2026-10-31:1:Alpha Corp", filingId, "TOP_10_DISCLOSED", null]);
    await client.query(insertSql, [fundId, null, "2026-10-31", 2, "Beta Inc", 5, source, "2026-10-31:2:Beta Inc", filingId, "TOP_10_DISCLOSED", null]);

    // 第二次抓取（同一個月重新排程）：MoneyDJ官方頁面把同權重的兩檔重新排序，rank=1現在變成
    // "Beta Inc"、rank=2變成"Alpha Corp"——rawName跟著rank對調，這正是757檔基金重複列的真實成因。
    await client.query(insertSql, [fundId, null, "2026-10-31", 1, "Beta Inc", 5, source, "2026-10-31:1:Beta Inc", filingId, "TOP_10_DISCLOSED", null]);
    await client.query(insertSql, [fundId, null, "2026-10-31", 2, "Alpha Corp", 5, source, "2026-10-31:2:Alpha Corp", filingId, "TOP_10_DISCLOSED", null]);

    const { rows } = await client.query(
      `SELECT rank, holding_name FROM holdings WHERE fund_id = $1 AND filing_id = $2 ORDER BY rank`,
      [fundId, filingId],
    );

    assert.equal(rows.length, 2, `預期同一個(fund_id, filing_id)只有2列（每個rank各一列），實際有${rows.length}列 -- 重複列沒有被修正`);
    assert.equal(rows[0].rank, 1);
    assert.equal(rows[0].holding_name, "Beta Inc", "rank=1應該被第二次抓取的結果UPDATE覆蓋，不是新增一列");
    assert.equal(rows[1].rank, 2);
    assert.equal(rows[1].holding_name, "Alpha Corp", "rank=2應該被第二次抓取的結果UPDATE覆蓋，不是新增一列");

    console.log("PASS: MONEYDJ_HOLDINGS_RANK_CONFLICT_DEDUP — 排序不穩定(同rank換rawName)不再產生重複列，正確UPDATE覆蓋");
  } finally {
    await client.end(); // 連線關閉時暫存表自動丟棄，不留下任何痕跡
  }
}

main().catch((e) => {
  console.error("FAIL:", e);
  process.exitCode = 1;
});
