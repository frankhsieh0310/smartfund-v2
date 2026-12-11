import fs from "node:fs";
const results = JSON.parse(fs.readFileSync("scratch_bond_parse_results.json", "utf8"));

const values = results.map((r) =>
  `  ('${r.id}', ${r.couponRate}, ${r.maturityDate ? `'${r.maturityDate}'::date` : "NULL"})`
).join(",\n");

const sql = `-- ============================================================================
-- 提案：MoneyDJ基金月報債券持股的票面利率/到期日解析回填
-- 日期：2026-12-02
-- 對應：使用者第7項「實作那6,421筆可以百分之百確定的解析，617筆被截斷的保持空值」
--       （這次完整分類後實際數字是：6,111筆可安全解析＜5,509筆含完整到期日＋602筆只確定
--       票面利率、到期年月日不確定不猜、maturity_date留空＞；比先前報告Q估計的6,421筆略低，
--       因為這次新增了D-MMM-YYYY跟2位數年份這兩種格式規則，同時也更嚴格排除了「兩個數字都
--       ≤12、無法確定月/日順序」的真正歧義案例，原本報告Q的粗估沒有排除這些)。
--
-- 格式規則（VERIFIED，程式化解析，逐一寫明）：
--   1. DDMMMYYYY無分隔（例如"15APR2032"）——月份縮寫+4位年份，不會錯。
--   2. D-MMM-YYYY有連字號（例如"5-FEB-2029"、"4-SEPT-2035"，SEPT是這個來源裡SEP的4字母
--      變體）——同上，不會錯。
--   3. 兩個數字+4位年份、用"/"或"."分隔（例如"15/01/2029"或"15.05.2029"）——只有其中一個
--      數字>12時才能確定哪個是日、哪個是月；兩個都≤12（例如"01/05/2031"可能是1月5日也可能
--      是5月1日）就是真正的格式歧義，這次不猜、不解析。
--   4. 同上但年份只有2位數（例如"12/17/26"）——只在能確定月/日順序時才解析，年份用00-79→
--      20xx展開（這個資料來源裡的到期年份本來就都在近未來，不會是1900年代）。
--   5. 只有到期年份、沒有月日（例如"7.36% 2052"）——票面利率確定可以寫入，到期日完全留空
--      （不是「截斷」，是這個來源本來就只公布年份）。
--
-- 已確認目前這12,000筆候選列的coupon_rate/maturity_date全部是NULL（純新增、不覆蓋任何既有
-- 值）。
-- ============================================================================

BEGIN;

CREATE TEMP TABLE tmp_bond_parse (holding_id text, coupon_rate numeric, maturity_date date);
INSERT INTO tmp_bond_parse (holding_id, coupon_rate, maturity_date) VALUES
${values};

-- ---- 前置檢查／自動中止 ----
DO $$
DECLARE
  v_count int;
  v_not_null_already int;
  v_bad_coupon int;
BEGIN
  SELECT count(*) INTO v_count FROM tmp_bond_parse;
  RAISE NOTICE '候選解析筆數：%', v_count;
  IF v_count < 5000 OR v_count > 7000 THEN
    RAISE EXCEPTION '中止：筆數 % 超出預期範圍(5000-7000)，請重新查證', v_count;
  END IF;

  SELECT count(*) INTO v_not_null_already FROM tmp_bond_parse t
    JOIN holdings h ON h.id = t.holding_id
    WHERE h.coupon_rate IS NOT NULL OR h.maturity_date IS NOT NULL;
  IF v_not_null_already > 0 THEN
    RAISE EXCEPTION '中止：% 筆holdings的coupon_rate/maturity_date已經有值了，不是單純新增，可能跟其他程序衝突', v_not_null_already;
  END IF;

  SELECT count(*) INTO v_bad_coupon FROM tmp_bond_parse WHERE coupon_rate < 0 OR coupon_rate > 25;
  IF v_bad_coupon > 0 THEN
    RAISE EXCEPTION '中止：% 筆coupon_rate超出合理範圍(0-25%%)，解析規則可能有誤', v_bad_coupon;
  END IF;
END $$;

-- ---- 備份 ----
CREATE TABLE IF NOT EXISTS backup_20261202_bond_parse_holdings AS
SELECT h.* FROM holdings h JOIN tmp_bond_parse t ON t.holding_id = h.id;

-- ---- 執行 ----
UPDATE holdings h
SET coupon_rate = t.coupon_rate, maturity_date = t.maturity_date
FROM tmp_bond_parse t
WHERE h.id = t.holding_id;

-- ---- 執行後驗證 ----
SELECT
  (SELECT count(*) FROM backup_20261202_bond_parse_holdings) AS backed_up_count,
  (SELECT count(*) FROM holdings h JOIN tmp_bond_parse t ON t.holding_id = h.id WHERE h.coupon_rate IS NOT NULL) AS written_coupon_count,
  (SELECT count(*) FROM holdings h JOIN tmp_bond_parse t ON t.holding_id = h.id WHERE h.maturity_date IS NOT NULL) AS written_maturity_count;

COMMIT;

-- ============================================================================
-- 復原方式：
-- UPDATE holdings h SET coupon_rate = b.coupon_rate, maturity_date = b.maturity_date
--   FROM backup_20261202_bond_parse_holdings b WHERE h.id = b.id;
-- ============================================================================
`;

fs.writeFileSync("C:/Users/User/Desktop/tw-data-updater/review-output/2026-12-02_bond_coupon_maturity_parse_PROPOSAL.sql", sql, "utf8");
console.log("written, length:", sql.length);
