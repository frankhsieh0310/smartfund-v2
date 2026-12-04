// 2026-12-05：MoneyDJ候選比對——沿用FundClear那套「幣別+級別雙重核對」原則，但MoneyDJ自己的
// 基金命名習慣跟FundClear/我們資料庫不同（例如MoneyDJ「...-B配息(台幣)」是級別字母緊接在
// 「配息/不配息/類型」前面，不是緊接在幣別前面；我們資料庫裡像「...-新台幣B(配息)」又是幣別在
// 前、字母在後）。原本fundClearMatch.ts的extractShareClassToken只認「字母緊接幣別」這一種順序，
// 拿來比對MoneyDJ候選時幾乎全部NO_CANDIDATE（實測前3檔全部失敗，不是巧合）。這裡另外寫一個
// 更寬鬆、不影響FundClear既有比對邏輯的版本，只用在MoneyDJ這條路徑。
import { extractCurrency as extractCurrencyStrict } from "./fundClearMatch";

// MoneyDJ常用「台幣」（不帶「新」字），FundClear/我們資料庫一律用「新台幣」/「新臺幣」——
// 兩邊命名習慣不同，不能直接共用同一份幣別關鍵字表，否則MoneyDJ候選的幣別永遠抽不出來。
export function extractCurrency(name: string): string | null {
  const strict = extractCurrencyStrict(name);
  if (strict) return strict;
  if (/(?<!新)台幣/.test(name)) return "TWD";
  return null;
}

const CLASS_PATTERNS = [
  // 字母緊接在幣別之前（FundClear常見："-A新臺幣"）
  /([A-Z]{1,3})\s*(?:類型)?\s*[-－]?\s*(?:新臺幣|新台幣|美元|歐元|人民幣|澳幣|英鎊|日圓|日幣|港幣|$)/,
  // 字母緊接在「配息/不配息/類型」之前（MoneyDJ常見："-B配息(台幣)"）
  /[-－]([A-Z]{1,3})\s*(?:不配息|配息|類型)/,
  // 幣別在前、字母在後、緊接著"(配息)"或"(不配息)"（我們資料庫常見："-新台幣B(配息)"）
  /(?:新臺幣|新台幣|美元|歐元|人民幣|澳幣|英鎊|日圓|日幣|港幣)\s*([A-Z]{1,3})\s*[（(]/,
];

export function extractShareClassTokenLoose(name: string): string | null {
  const stripped = name.replace(/[（(][^）)]*[）)]/g, (m) => (/配息/.test(m) ? m : ""));
  for (const re of CLASS_PATTERNS) {
    const m = stripped.match(re) || name.match(re);
    if (m) return m[1];
  }
  return null;
}

export type MoneydjMatchOutcome =
  | { status: "MATCHED"; code: string }
  | { status: "NO_CANDIDATE" }
  | { status: "AMBIGUOUS"; candidateCodes: string[] }
  | { status: "ATTRIBUTE_UNRESOLVED"; reason: string };

export function matchMoneydjCandidate(targetName: string, candidates: Array<{ code: string; detailName: string }>): MoneydjMatchOutcome {
  const targetCurrency = extractCurrency(targetName);
  const targetClass = extractShareClassTokenLoose(targetName);
  if (!targetCurrency) return { status: "ATTRIBUTE_UNRESOLVED", reason: "TARGET_CURRENCY_NOT_FOUND" };

  const hits = candidates.filter((c) => {
    const cCurrency = extractCurrency(c.detailName);
    const cClass = extractShareClassTokenLoose(c.detailName);
    if (cCurrency !== targetCurrency) return false;
    if (targetClass === null && cClass === null) return true;
    return targetClass !== null && cClass !== null && targetClass === cClass;
  });

  if (hits.length === 0) return { status: "NO_CANDIDATE" };
  if (hits.length > 1) return { status: "AMBIGUOUS", candidateCodes: hits.map((h) => h.code) };
  return { status: "MATCHED", code: hits[0].code };
}
