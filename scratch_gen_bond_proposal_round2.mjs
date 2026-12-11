import fs from "node:fs";
const results = JSON.parse(fs.readFileSync("scratch_bond_parse_results_round2.json", "utf8"));

const values = results.map((r) =>
  `  ('${r.id}', ${r.couponRate}, ${r.maturityDate ? `'${r.maturityDate}'::date` : "NULL"})`
).join(",\n");

const sql = `-- ============================================================================
-- 提案：MoneyDJ債券持股票面利率/到期日解析回填（第二輪，補第一輪沒覆蓋到的格式）
-- 日期：2026-12-02
-- 對應：第一輪（2026-12-02_bond_coupon_maturity_parse_PROPOSAL.sql，已併入REVIEWED檔案
--       等待您執行）處理了6,111筆；這次針對剩下5,889筆繼續分類，新找到2,694筆可以安全
--       解析，分兩種情況：
--   1. 房貸轉付證券（GNMA/UMBS/FHLM/房貸信託等）——這類證券本質是一整池貸款，官方本來就
--      只公布利率、沒有單一到期日，不是被截斷，確認後面完全沒有任何數字或月份縮寫殘留才
--      歸入這類（避免把真正被截斷的也混進來）：coupon_rate寫入，maturity_date維持NULL。
--   2. 之前沒收進來的合法高息新興市場債券（例如土耳其32.6%、36%這類本國貨幣債券，票面
--      利率本來就可能超過25%）——第一輪把coupon上限訂在25%太嚴格，這次放寬到50%（仍然會
--      擋掉明顯錯誤的異常值），重新跑一次完整解析規則撈出這些漏掉的合法案例。
-- 剩下3,195筆（跟第一輪的確認被截斷的617筆是不同批，這批是這次重新分類後仍然無法確定的）
-- 繼續保持空值，不猜。
-- ============================================================================

BEGIN;

CREATE TEMP TABLE tmp_bond_parse_r2 (holding_id text, coupon_rate numeric, maturity_date date);
INSERT INTO tmp_bond_parse_r2 (holding_id, coupon_rate, maturity_date) VALUES
${values};

DO $$
DECLARE
  v_count int;
  v_not_null_already int;
  v_bad_coupon int;
BEGIN
  SELECT count(*) INTO v_count FROM tmp_bond_parse_r2;
  RAISE NOTICE '候選解析筆數：%', v_count;
  IF v_count < 2000 OR v_count > 3500 THEN
    RAISE EXCEPTION '中止：筆數 % 超出預期範圍(2000-3500)，請重新查證', v_count;
  END IF;

  SELECT count(*) INTO v_not_null_already FROM tmp_bond_parse_r2 t
    JOIN holdings h ON h.id = t.holding_id
    WHERE h.coupon_rate IS NOT NULL OR h.maturity_date IS NOT NULL;
  IF v_not_null_already > 0 THEN
    RAISE EXCEPTION '中止：% 筆holdings的coupon_rate/maturity_date已經有值了，不是單純新增，可能跟其他程序衝突', v_not_null_already;
  END IF;

  SELECT count(*) INTO v_bad_coupon FROM tmp_bond_parse_r2 WHERE coupon_rate < 0 OR coupon_rate > 50;
  IF v_bad_coupon > 0 THEN
    RAISE EXCEPTION '中止：% 筆coupon_rate超出合理範圍(0-50%%)，解析規則可能有誤', v_bad_coupon;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS backup_20261202_bond_parse_holdings_round2 AS
SELECT h.* FROM holdings h JOIN tmp_bond_parse_r2 t ON t.holding_id = h.id;

UPDATE holdings h
SET coupon_rate = t.coupon_rate, maturity_date = t.maturity_date
FROM tmp_bond_parse_r2 t
WHERE h.id = t.holding_id;

SELECT
  (SELECT count(*) FROM backup_20261202_bond_parse_holdings_round2) AS backed_up_count,
  (SELECT count(*) FROM holdings h JOIN tmp_bond_parse_r2 t ON t.holding_id = h.id WHERE h.coupon_rate IS NOT NULL) AS written_coupon_count,
  (SELECT count(*) FROM holdings h JOIN tmp_bond_parse_r2 t ON t.holding_id = h.id WHERE h.maturity_date IS NOT NULL) AS written_maturity_count;

COMMIT;

-- ============================================================================
-- 復原方式：
-- UPDATE holdings h SET coupon_rate = b.coupon_rate, maturity_date = b.maturity_date
--   FROM backup_20261202_bond_parse_holdings_round2 b WHERE h.id = b.id;
-- ============================================================================
`;

fs.writeFileSync("C:/Users/User/Desktop/tw-data-updater/review-output/2026-12-02_bond_coupon_maturity_parse_round2_PROPOSAL.sql", sql, "utf8");
console.log("written, length:", sql.length);
