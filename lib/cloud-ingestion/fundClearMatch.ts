// 2026-12-04（使用者指示：比對FundClear候選代碼時必須同時核對幣別與級別代碼，不准只靠名稱
// 相似度）：上一輪用簡單字串包含比對，實測把「-A新臺幣」錯配到美元的NB級別（都含「富邦景氣
// 循環多元資產組合基金」這個家族名稱子字串，但級別/幣別完全不同），這次改成分開抽出幣別跟
// 級別token，兩者都要一致才算match，任何一邊抽不出來或兜不起來就算「無法比對」，不猜。
const CURRENCY_KEYWORDS: Array<[RegExp, string]> = [
  [/新臺幣|新台幣/, "TWD"], [/美元/, "USD"], [/歐元/, "EUR"], [/人民幣/, "CNY"],
  [/澳幣/, "AUD"], [/英鎊/, "GBP"], [/日圓|日幣/, "JPY"], [/港幣/, "HKD"],
  [/南非幣/, "ZAR"], [/紐幣|紐西蘭幣/, "NZD"], [/加幣/, "CAD"], [/人民幣/, "CNH"],
];

export function extractCurrency(name: string): string | null {
  for (const [re, code] of CURRENCY_KEYWORDS) if (re.test(name)) return code;
  return null;
}

// 級別token：名稱裡「基金」之後、幣別括號之前的那一小段，通常是"-A"/"NB"/"N"這種字母組合，
// 可能緊接在基金名稱後面也可能前面多一個"-"或空格。只取第一段連續的大寫英文字母（1~3碼），
// 抓不到就回傳null（例如完全沒有級別標示的基金，這種只能在雙邊都是null時才算一致）。
export function extractShareClassToken(name: string): string | null {
  // 先把幣別關鍵字跟括號整段拿掉，避免"美元"裡的英文字母(無，但保險起見)或"(新臺幣)"干擾。
  const stripped = name.replace(/[（(][^）)]*[）)]/g, "");
  const m = stripped.match(/([A-Z]{1,3})\s*(?:類型)?\s*[-－]?\s*(?:新臺幣|新台幣|美元|歐元|人民幣|澳幣|英鎊|日圓|日幣|港幣|$)/);
  return m ? m[1] : null;
}

export type ConfidentMatch = { code: string; reason: "CURRENCY_AND_CLASS_MATCH" };
export type MatchOutcome =
  | { status: "MATCHED"; code: string }
  | { status: "NO_CANDIDATE" }
  | { status: "AMBIGUOUS"; candidateCodes: string[] }
  | { status: "ATTRIBUTE_UNRESOLVED"; reason: string };

/** candidates：每個FundClear代碼實際抓到的detail name（中英文皆可，取其中一個比對得到幣別/
 * 級別即可）。targetName：我們資料庫裡那筆基金的名稱。 */
export function matchFundClearCandidate(targetName: string, candidates: Array<{ code: string; detailName: string }>): MatchOutcome {
  const targetCurrency = extractCurrency(targetName);
  const targetClass = extractShareClassToken(targetName);
  if (!targetCurrency) return { status: "ATTRIBUTE_UNRESOLVED", reason: "TARGET_CURRENCY_NOT_FOUND" };

  const hits = candidates.filter((c) => {
    const cCurrency = extractCurrency(c.detailName);
    const cClass = extractShareClassToken(c.detailName);
    if (cCurrency !== targetCurrency) return false;
    // 級別token兩邊都抓不到時，視為一致（代表這個基金家族沒有多級別區分，只有單一類型）；
    // 其中一邊抓得到、另一邊抓不到，或抓到但不同，都不算一致。
    if (targetClass === null && cClass === null) return true;
    return targetClass !== null && cClass !== null && targetClass === cClass;
  });

  if (hits.length === 0) return { status: "NO_CANDIDATE" };
  if (hits.length > 1) return { status: "AMBIGUOUS", candidateCodes: hits.map((h) => h.code) };
  return { status: "MATCHED", code: hits[0].code };
}
