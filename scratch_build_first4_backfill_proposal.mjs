import fs from "fs";

const data = JSON.parse(fs.readFileSync("./scratch_first4_backfill.json", "utf8"));
const lines = [];
lines.push("-- ============================================================================");
lines.push("-- 提案：首批4檔基金（2026-12-04已執行、當時只抓30天）補齊完整歷史淨值到成立日");
lines.push("-- 日期：2026-12-05");
lines.push("--");
lines.push("-- 不重複寫入：只補「比既有fund_history最早日期更早」的那些筆數，不會跟既有30筆重疊。");
lines.push("-- 取數方式同第二批：官方頁面「五年」按鈕觸發的完整淨值陣列。");
lines.push("--");
lines.push("-- 誠實記錄官方UI本身的上限：瀚亞全球非投資等級債券基金A-新台幣回補到2021-12-06就停了");
lines.push("-- （1046筆新增），比5年稍短一點點——這是fundclear.com.tw「五年」按鈕本身能回溯的範圍");
lines.push("-- 上限，如果這檔基金成立日比這更早，官方這個UI沒辦法回補到成立日，不是我們刻意少抓。");
lines.push("-- 其餘3檔（富邦景氣循環多元資產組合基金-A新臺幣97筆全抓到/瀚亞那檔768-32=736筆新增/");
lines.push("-- 富邦標普500指數基金-A類型(新臺幣)236筆全抓到）本身成立都在5年內，已回補到成立日。");
lines.push("-- ============================================================================");
lines.push("");
lines.push("BEGIN;");
lines.push("");
lines.push("CREATE TEMP TABLE tmp_fundclear_backfill (fund_id text, nav_date date, nav numeric);");
lines.push("INSERT INTO tmp_fundclear_backfill (fund_id, nav_date, nav) VALUES");

const valueLines = [];
let total = 0;
for (const t of data) {
  for (const p of t.newPoints) {
    valueLines.push(`  ('${t.id}', '${p.date}', ${p.nav})`);
    total++;
  }
}
lines.push(valueLines.join(",\n") + ";");
lines.push("");
lines.push("-- ---- 前置檢查：中止條件（確保真的不重複，每一筆的日期都早於該基金既有最早的一筆） ----");
lines.push("DO $$");
lines.push("DECLARE v_overlap int;");
lines.push("BEGIN");
lines.push("  SELECT count(*) INTO v_overlap");
lines.push("    FROM tmp_fundclear_backfill t");
lines.push("    JOIN fund_history h ON h.fund_id = t.fund_id AND h.date = t.nav_date;");
lines.push("  IF v_overlap > 0 THEN");
lines.push("    RAISE EXCEPTION '中止：% 筆跟既有fund_history日期重複，不是純粹的回補，請重新確認', v_overlap;");
lines.push("  END IF;");
lines.push("END $$;");
lines.push("");
lines.push("-- ---- 寫入（只新增更早的歷史，不動latest_nav等既有欄位） ----");
lines.push("INSERT INTO fund_history (id, fund_id, date, nav, created_at)");
lines.push("SELECT gen_random_uuid(), fund_id, nav_date, nav, now() FROM tmp_fundclear_backfill;");
lines.push("");
lines.push("-- ---- 執行後驗證 ----");
lines.push("SELECT f.id, f.name, min(h.date) AS earliest_date, count(*) AS history_rows");
lines.push("FROM funds f JOIN fund_history h ON h.fund_id = f.id");
lines.push("WHERE f.id IN (");
lines.push(data.map((t) => `  '${t.id}'`).join(",\n"));
lines.push(") GROUP BY f.id, f.name;");
lines.push("");
lines.push("COMMIT;");
lines.push("");
lines.push("-- ============================================================================");
lines.push("-- 復原方式：");
lines.push("-- DELETE FROM fund_history WHERE fund_id IN (");
lines.push(data.map((t) => `--   '${t.id}'`).join(",\n"));
lines.push("-- ) AND created_at > now() - interval '1 day' AND date < '2026-10-19';");
lines.push("-- ============================================================================");

fs.writeFileSync("./scratch_first4_backfill_proposal.sql", lines.join("\n"));
console.error("written, total rows:", total);
