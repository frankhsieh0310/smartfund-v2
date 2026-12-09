// 2026-12-09（本輪驗證發現、修正後補測試）：詐騙關鍵字規則原本沒加i旗標，「加LINE」「加Line」
// 這類大小寫變化不會被單獨擋到（之前帶測清單範例「加LINE保證獲利」只是靠同一條規則裡的
// 「保證獲利」才被擋住，掩蓋了這個瑕疵）。鎖住這個行為：以後如果i旗標又被不小心拿掉，這個
// 測試會失敗。
import { test } from "node:test";
import assert from "node:assert/strict";
import { containsProfanity } from "../lib/forum/profanityFilter.ts";

test("大小寫變化的詐騙關鍵字都要被擋下", () => {
  assert.ok(containsProfanity("加LINE聊"), "大寫LINE沒有被擋到");
  assert.ok(containsProfanity("加Line聊"), "首字大寫Line沒有被擋到");
  assert.ok(containsProfanity("加line聊"), "全小寫line沒有被擋到");
  assert.ok(containsProfanity("加微信"), "加微信沒有被擋到");
});

test("帶測清單原始範例仍然被擋下", () => {
  assert.ok(containsProfanity("加LINE保證獲利"));
  assert.ok(containsProfanity("幹你"));
});

test("一般正常金融討論用語不誤判", () => {
  assert.ok(!containsProfanity("這支ETF的資產配置偏向美股科技股"));
  assert.ok(!containsProfanity("這次財報asset成長不錯，class A股優於class B股"));
});
