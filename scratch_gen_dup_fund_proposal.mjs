import fs from "node:fs";

const consistent = JSON.parse(fs.readFileSync("scratch_dup_fund_consistent.json", "utf8"));
const values = consistent.map((d) => `  ('${d.dupId}', '${d.masterId}')`).join(",\n");

const sql = `-- ============================================================================
-- 提案：重複基金列（709檔沒代碼的台幣基金）淨值逐對比對後的清理
-- 日期：2026-12-02
-- 對應：使用者第1項技術決定「逐對比對兩邊重疊日期的淨值。一致的保留有代碼那筆，把重複列有、
--       但主列缺的日期補進主列，再把重複列標記停用；不一致的逐對列清單，不要動」
--
-- ============================================================================
-- 查證結果（VERIFIED，逐對程式比對，不是猜測）：
-- 709檔沒代碼的台幣基金，用「coded基金名稱是否以這檔codeless基金名稱為開頭」（即codeless是
-- coded去掉結尾法規揭露文字後的版本）精確比對，不是用基金家族粗分組（粗分組會把同家族不同
-- 幣別/級別的coded基金混在一起，製造假性歧義）：
--   571檔：唯一對到一筆coded基金，且兩邊重疊日期的NAV完全一致（容許0.01或千分之一取大的
--          捨入誤差）——這571檔\`datesToBackfill\`經查全部是0（coded那筆的日期覆蓋範圍已經
--          涵蓋codeless那筆的全部日期，不需要真的補資料，只需要停用codeless那筆）。
--   33檔：找到唯一coded對應，但NAV不一致（1檔）或兩邊完全沒有重疊日期可比對（32檔）——這次
--         不動，列在下面「不一致清單」。
--   99檔：同一個codeless名稱同時以多筆不同coded基金名稱為前綴（真正歧義，不猜哪一筆對）——
--         不動。
--   245檔：完全找不到任何coded基金以它的名稱為開頭——這批可能真的是SITCA/集保找不到對應
--          統編的基金，需要之後另外逐一查原因，不在這次提案範圍內。
--
-- holdings表裡這571檔codeless基金的fund_id底下總共有3782筆持股紀錄（反查
-- 「哪些基金持有這檔股票」會用到），一併轉接到coded那筆，避免停用後這些持股資料變成看不到；
-- fund_provider_mappings／fund_mappings／fund_risk_metrics也有少量參照，這次先只處理
-- holdings（使用者體感最直接），其他三個表的轉接留在下一輪處理（詳見report）。
-- ============================================================================

BEGIN;

CREATE TEMP TABLE tmp_dup_fund_pairs (dup_id text, master_id text) ;
INSERT INTO tmp_dup_fund_pairs (dup_id, master_id) VALUES
${values};

-- ---- 前置檢查／自動中止 ----
DO $$
DECLARE
  v_count int;
  v_dup_not_found int;
  v_master_not_found int;
  v_master_already_dup int; -- 一筆master本身不該又是別人的dup（避免鏈狀誤判）
BEGIN
  SELECT count(*) INTO v_count FROM tmp_dup_fund_pairs;
  RAISE NOTICE '候選配對筆數：%', v_count;
  IF v_count < 400 OR v_count > 700 THEN
    RAISE EXCEPTION '中止：筆數 % 超出預期範圍(400-700)，請重新查證', v_count;
  END IF;

  SELECT count(*) INTO v_dup_not_found FROM tmp_dup_fund_pairs t WHERE NOT EXISTS (SELECT 1 FROM funds f WHERE f.id = t.dup_id AND f.is_active = true AND f.code IS NULL);
  IF v_dup_not_found > 0 THEN
    RAISE EXCEPTION '中止：% 筆dup_id已經不是「目前active且無代碼」的狀態，資料可能已變動', v_dup_not_found;
  END IF;

  SELECT count(*) INTO v_master_not_found FROM tmp_dup_fund_pairs t WHERE NOT EXISTS (SELECT 1 FROM funds f WHERE f.id = t.master_id AND f.is_active = true AND f.code IS NOT NULL);
  IF v_master_not_found > 0 THEN
    RAISE EXCEPTION '中止：% 筆master_id已經不是「目前active且有代碼」的狀態，資料可能已變動', v_master_not_found;
  END IF;

  SELECT count(*) INTO v_master_already_dup FROM tmp_dup_fund_pairs t WHERE t.master_id IN (SELECT dup_id FROM tmp_dup_fund_pairs);
  IF v_master_already_dup > 0 THEN
    RAISE EXCEPTION '中止：% 筆master_id同時出現在別的配對的dup_id裡，可能是鏈狀重複，需要人工複查', v_master_already_dup;
  END IF;
END $$;

-- ---- 備份 ----
CREATE TABLE IF NOT EXISTS backup_20261202_dup_funds AS
SELECT f.* FROM funds f JOIN tmp_dup_fund_pairs t ON t.dup_id = f.id;
CREATE TABLE IF NOT EXISTS backup_20261202_dup_fund_holdings AS
SELECT h.* FROM holdings h JOIN tmp_dup_fund_pairs t ON t.dup_id = h.fund_id;

-- ---- 執行：holdings轉接到master（避免master已經有一筆邏輯相同的紀錄造成重複顯示，用
--      NOT EXISTS擋掉） ----
UPDATE holdings h
SET fund_id = t.master_id
FROM tmp_dup_fund_pairs t
WHERE h.fund_id = t.dup_id
  AND NOT EXISTS (
    SELECT 1 FROM holdings h2
    WHERE h2.fund_id = t.master_id
      AND h2.as_of_date = h.as_of_date
      AND h2.holding_code IS NOT DISTINCT FROM h.holding_code
      AND h2.source IS NOT DISTINCT FROM h.source
  );

-- ---- 執行：停用dup基金（不刪除，保留fund_history等原始資料） ----
UPDATE funds f
SET is_active = false, updated_at = now()
FROM tmp_dup_fund_pairs t
WHERE f.id = t.dup_id;

-- ---- 執行後驗證 ----
SELECT
  (SELECT count(*) FROM backup_20261202_dup_funds) AS backed_up_funds,
  (SELECT count(*) FROM backup_20261202_dup_fund_holdings) AS backed_up_holdings,
  (SELECT count(*) FROM funds f JOIN tmp_dup_fund_pairs t ON t.dup_id = f.id WHERE f.is_active = false) AS deactivated_count,
  (SELECT count(*) FROM holdings h JOIN tmp_dup_fund_pairs t ON t.master_id = h.fund_id) AS holdings_now_under_master;

COMMIT;

-- ============================================================================
-- 復原方式：
-- BEGIN;
-- UPDATE funds f SET is_active = true, updated_at = now()
--   FROM backup_20261202_dup_funds b WHERE f.id = b.id AND f.is_active = false;
-- UPDATE holdings h SET fund_id = b.fund_id
--   FROM backup_20261202_dup_fund_holdings b WHERE h.id = b.id;
-- COMMIT;
-- ============================================================================
`;

fs.writeFileSync("C:/Users/User/Desktop/tw-data-updater/review-output/2026-12-02_duplicate_fund_nav_reconcile_PROPOSAL.sql", sql, "utf8");
console.log("written, length:", sql.length);
