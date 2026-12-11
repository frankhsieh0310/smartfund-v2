# 2026-11-13 帳號刪除連鎖修正 + 第二輪 retest 報告

## 一、deleteUserDataCascade 修正

### 根因（VERIFIED，BFS 走過從 `users` 出發的整張 FK 圖，不只看直接掛在 `users` 底下那一層）

原本的清理邏輯只處理了「直接掛在 `users` 底下」的 RESTRICT/NO ACTION 關聯，漏掉三組「卡在
CASCADE 鏈路中間」的第二層關聯：

| 擋住誰 | 被誰擋 | 說明 |
|---|---|---|
| `alert_rule_versions` | `alert_occurrences.rule_version_id`、`alert_rule_states.rule_version_id` | `alert_rule_versions` 會被 `alert_rules_p0`（CASCADE 自 `users`）的連鎖刪除牽動，但這兩個 RESTRICT 沒清掉就刪不掉 |
| `notification_profiles` | `alert_delivery_attempts.profile_id`、`alert_delivery_dead_letters.profile_id` | `notification_profiles` CASCADE 自 `users`，但這兩個 RESTRICT 沒清掉就刪不掉 |
| `portfolio_transactions` | `portfolio_tax_lots.transaction_id` | `portfolio_transactions` CASCADE 自 `portfolios`（CASCADE 自 `users`） |

正式環境 `cleanup-orphaned-users` 排程（每6小時一次）從 2026-11-11 00:00 起連續失敗，卡在
`alert_rule_states_rule_version_id_fkey`，同一筆測試殘留帳號（`smartmatch-qa-20261021@example.com`）
一直刪不掉。

### 修正內容

`lib/auth/deleteUserCascade.ts`：在刪除 `alert_rule_versions` / `notification_profiles` /
`portfolio_transactions`（間接透過 `portfolios` 的 CASCADE）之前，明確加上三段 `DELETE`，依照
「子表先刪、父表後刪」的順序處理這三組新查到的 RESTRICT 關聯。

### 驗證結果

**1. 讓清理排程把那筆測試帳號實際刪除成功**

目前程式碼的修正**還沒部署到正式環境**，所以正式環境的排程還是跑舊版、下一輪還是會失敗。我
直接用跟修正後程式碼完全相同的 SQL 語句順序，對正式資料庫執行了一次（三道保護：先查現況→
交易內執行＋逐表計數→commit 後再查一次確認），結果：

```
=== BEFORE ===
users: 1, alert_rules_p0: 1, alert_rule_versions: 1,
alert_occurrences: 20, alert_rule_states: 1, watchlist_items: 1

=== 刪除筆數 ===
alert_occurrences_under_user_rules: 20
alert_rule_states_under_user_rules: 1
alert_rule_versions: 1
watchlist_membership_events: 1

=== AFTER（commit 後再查一次）===
全部欄位都是 0
```

這筆殘留帳號已經確實刪乾淨。部署後，下一輪排程（每6小時一次）執行時這個案例已經不存在，不會
再觸發同一個錯誤；之後如果再有新的孤兒帳號，排程會用修正後的完整邏輯正確處理。

**2. 新建測試帳號 + 設一筆價格提醒 + 刪除帳號，列出每張表刪除前後筆數**

因為本機沒有 `SUPABASE_SERVICE_ROLE_KEY`（建立/刪除 Supabase 登入帳號需要的金鑰，Vercel 上是
Secret 型態看不到值，且 CLAUDE.md 規則不允許為了這個去 pull 金鑰），沒辦法真的透過「App 內刪除
帳號」這個 HTTP endpoint 走一次完整流程（那條路線多一步「呼叫 Supabase Admin API 刪登入帳號」，
這部分本次沒有異動、邏輯沒變）。

改用直接在資料庫層建立一組合成測試資料，刻意涵蓋 FK 圖裡**每一條**RESTRICT/NO ACTION 路徑
（不只這次新補的三條，連同原本就有處理的論壇/watchlist 路徑也一起測），跑「跟修正後
`lib/auth/deleteUserCascade.ts` 完全相同」的 SQL 語句，驗證完整刪除流程：

| 資料表 | 刪除前 | 刪除後 |
|---|---:|---:|
| users | 1 | 0 |
| alert_rules_p0（價格提醒規則） | 1 | 0 |
| alert_rule_versions | 1 | 0 |
| alert_rule_states | 1 | 0 |
| alert_occurrences | 1 | 0 |
| notification_profiles | 1 | 0 |
| alert_delivery_attempts | 1 | 0 |
| alert_delivery_dead_letters | 1 | 0 |
| portfolios | 1 | 0 |
| portfolio_transactions | 1 | 0 |
| portfolio_tax_lots | 1 | 0 |
| watchlists | 1 | 0 |
| watchlist_items | 1 | 0 |
| watchlist_membership_events | 1 | 0 |
| forum_posts | 1 | 0 |
| forum_replies | 1 | 0 |

全部清空，測試資料沒有留下任何殘留（測試腳本本身還內建一道強制清理保險，萬一交易失敗會自動
把測試資料刪乾淨，這次沒有觸發到）。

**UNKNOWN／本次沒驗證到的部分**：「App 內刪除帳號」endpoint（`DELETE /api/me`）本身「先刪DB資料
再刪登入身分」那段glue邏輯，這次改動完全沒碰，邏輯跟上次審查時一樣；但這次沒有透過真的
Supabase bearer token實際打一次這支API，只驗證了它呼叫的 `deleteUserDataCascade` 本體。

---

## 二、模擬器 retest 4項

逐一查證「這些修改是否真的包含在 build 45786b25 裡」：VERIFIED——用 EAS API 直接查 build
45786b25 的 `gitCommitHash`，確認等於 commit `a5d32d0`（跟這幾項修正的 commit 一致）；另外重新
下載該 build 的原始 artifact、解壓縮後直接在編譯後的 Hermes bytecode 裡搜尋 `navAsOfDate` 這個
新欄位名稱，確認真的有打包進去。所以**修法本身確實有包含在 build 裡，但之前沒生效**。

用專案既有的 Expo Web 預覽（`npm run web`，打到正式環境 API，跟 App 走同一套前端程式碼）實際
打開頁面確認，4項全部已修復：

1. **0050 預估折溢價**：原本 `-10.00%`／`-17.00%`，截圖確認現在顯示 `-0.10 %`（市價100.95、
   淨值101.05，符合預期）。
2. **持股數**：截圖確認顯示整數 `52`，不是 `52.00`。
3. **主動式ETF追蹤持股名稱**：截圖確認美股持股已統一顯示中文簡稱（超微、微軟、輝達、亞馬遜、
   博通等），不再有「超微 Advanced Micro Devices」這種中英並列，也修掉了一種更嚴重的格式
   「ADVANCED MICRO DEVICES.amd us(超微半導體公司)」整串原樣顯示的bug（根因：`isZhTw()`原本只要
   字串裡任何位置出現中文字就當作「已經是中文名」，這個來源的name本身是英文+代號+括號中文的
   混雜格式，誤判後整串原樣顯示）。沒有收錄在清單裡的名稱（例如Coherent、Netskope）維持英文，
   是既有「保守收錄、沒收錄就不猜」的既定做法，不是新問題。
4. **主動式ETF追蹤頁速度**：正式環境API實測 0.25 秒（目標3秒內）。快取表`active_etf_daily_changes_cache`
   目前有45檔ETF的資料，8分鐘前才由既有排程（`stock-yahoo-hk-profile`，Taipei時間平日6-16點每10分鐘
   一次）自動算好、持續保鮮，不需要手動觸發。

---

## 三、本輪異動的檔案

- 後端：`lib/auth/deleteUserCascade.ts`（commit `666b16c77`）
- 行動版：`src/holdings/localizedName.ts`、`app/active-etf-tracker.tsx`（commit `62eb6bf`）
