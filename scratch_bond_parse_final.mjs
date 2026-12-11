import pg from "pg";
import fs from "node:fs";
const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
await c.connect();

const MONTHS = { JAN: 1, FEB: 2, MAR: 3, APR: 4, MAY: 5, JUN: 6, JUL: 7, AUG: 8, SEP: 9, OCT: 10, NOV: 11, DEC: 12 };

function parseBond(name) {
  const couponMatch = name.match(/(\d{1,2}(?:\.\d{1,4})?)%/);
  if (!couponMatch) return null;
  const couponRate = Number(couponMatch[1]);
  // 2026-12-02（VERIFIED）: 上限原本訂25%，實測土耳其(32.6%)等新興市場本國貨幣債券coupon本來
  // 就常見超過25%，太嚴格會把真實資料誤判成錯誤——改成50%，仍然能擋掉明顯錯誤的數字。
  if (!Number.isFinite(couponRate) || couponRate < 0 || couponRate > 50) return null; // sanity bound

  const rest = name.slice(couponMatch.index + couponMatch[0].length);

  // 1) DDMMMYYYY, no separators, e.g. "15APR2032" -- always unambiguous. Trailing boundary is
  // "not immediately followed by another digit" rather than \b, because \b does not fire between
  // a digit and a following letter (both are "word" characters) -- this was silently rejecting
  // real matches like "08AUG2028WI" (WI = "when-issued" marker right after the year).
  let m = rest.match(/\b(\d{1,2})(JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)(\d{4})(?!\d)/i);
  if (m) {
    const day = Number(m[1]), month = MONTHS[m[2].toUpperCase()], year = Number(m[3]);
    if (day >= 1 && day <= 31 && year >= 2024 && year <= 2080) {
      return { couponRate, maturityDate: isoDate(year, month, day) };
    }
  }

  // 2) D-MMM-YYYY with hyphens, e.g. "5-FEB-2029", "4-SEPT-2035" -- always unambiguous (SEPT is
  // an observed 4-letter variant of SEP in this source).
  m = rest.match(/\b(\d{1,2})-(JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|SEPT|OCT|NOV|DEC)-(\d{4})\b/i);
  if (m) {
    const day = Number(m[1]), month = MONTHS[m[2].toUpperCase().slice(0, 3)], year = Number(m[3]);
    if (day >= 1 && day <= 31 && year >= 2024 && year <= 2080) {
      return { couponRate, maturityDate: isoDate(year, month, day) };
    }
  }

  // 3) Two-separator date with a 4-digit year: "DD/MM/YYYY" or "MM/DD/YYYY" or "DD.MM.YYYY", but
  // reject if immediately followed by more digits (source corruption, e.g. "06/30/20312030").
  m = rest.match(/\b(\d{1,2})[./](\d{1,2})[./](\d{4})(?!\d)/);
  if (m) {
    const a = Number(m[1]), b = Number(m[2]), year = Number(m[3]);
    if (year >= 2024 && year <= 2080) {
      let day = null, month = null;
      if (a > 12 && b <= 12) { day = a; month = b; }
      else if (b > 12 && a <= 12) { day = b; month = a; }
      // both <=12: genuinely ambiguous (could be MM/DD or DD/MM) -- do not guess, leave unparsed.
      if (day !== null && day >= 1 && day <= 31) {
        return { couponRate, maturityDate: isoDate(year, month, day) };
      }
    }
  }

  // 4) Same as above but a 2-digit year, e.g. "UST BILLS 0% 12/17/26" -- only expand the century
  // when the day/month order is unambiguous (one part >12); near-term T-bill/note maturities are
  // always in the near future, so 00-79 -> 20xx is safe here (never an 1900s instrument on this
  // platform).
  m = rest.match(/\b(\d{1,2})[./](\d{1,2})[./](\d{2})\b(?!\d)/);
  if (m) {
    const a = Number(m[1]), b = Number(m[2]), yy = Number(m[3]);
    let day = null, month = null;
    if (a > 12 && b <= 12) { day = a; month = b; }
    else if (b > 12 && a <= 12) { day = b; month = a; }
    if (day !== null && day >= 1 && day <= 31 && yy <= 79) {
      return { couponRate, maturityDate: isoDate(2000 + yy, month, day) };
    }
  }

  // 3) Year-only after the coupon (nothing else), e.g. "7.36% 2052" -- coupon certain, exact date
  // unknown (not guessed), so maturityDate stays null; still worth writing the coupon alone.
  m = rest.match(/^\s*(\d{4})\s*$/);
  if (m) {
    const year = Number(m[1]);
    if (year >= 2024 && year <= 2080) return { couponRate, maturityDate: null };
  }

  // 6) 單斜線「月/2位年」、沒有日（例如"4/32 144A"、"6/32"——這個來源本來就只給月+年，沒有
  // 日可以確定，不是被截斷）：coupon確定可以寫入，maturityDate留空，不猜日期。用行尾或後面
  // 接著"144A"這種固定後綴來確認這真的是「只有月/年」，不是被截斷的「月/日/年」少了最後一段
  // （那種truncation pattern已經在前面規則處理過，到這裡還沒解析掉的斜線型態才適用）。
  m = rest.match(/^\s*\d{1,2}\/\d{2}(?:\s+144A)?\s*$/);
  if (m) return { couponRate, maturityDate: null };

  // 7) 票面利率後面什麼都沒有（例如抵押貸款轉付證券GNMA/UMBS/FHLM/房貸信託——這類證券本來
  // 就是一整池貸款，沒有單一到期日可以寫，不是被截斷）：只要後面沒有任何看起來像日期片段的
  // 殘留字元（數字、月份縮寫），才當作「這個來源本來就只有利率」而不是「日期被砍掉只是看起來
  // 像沒有」，避免把真正被截斷的也歸進這類。
  if (!/\d|JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC/i.test(rest)) {
    return { couponRate, maturityDate: null };
  }

  return null; // truncated / unrecognized / ambiguous -- leave null, do not guess
}

function isoDate(y, m, d) {
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

const rows = await c.query(`SELECT id, holding_name FROM holdings WHERE source LIKE 'MONEYDJ%' AND holding_name ~ '[0-9](\\.[0-9]+)?%' AND coupon_rate IS NULL AND maturity_date IS NULL`);
const already = new Set([
  ...JSON.parse(fs.readFileSync("scratch_bond_parse_results_round1.json", "utf8")).map((r) => r.id),
  ...JSON.parse(fs.readFileSync("scratch_bond_parse_results_round2.json", "utf8")).map((r) => r.id),
]);
rows.rows = rows.rows.filter((r) => !already.has(r.id));
console.log("total candidate rows:", rows.rows.length);

let withDate = 0, couponOnly = 0, unparsed = 0;
const toWrite = [];
for (const row of rows.rows) {
  const parsed = parseBond(row.holding_name);
  if (!parsed) { unparsed++; continue; }
  if (parsed.maturityDate) withDate++; else couponOnly++;
  toWrite.push({ id: row.id, couponRate: parsed.couponRate, maturityDate: parsed.maturityDate });
}
console.log("parsed with full date:", withDate, "coupon-only (year unknown or year-only source):", couponOnly, "left unparsed (truncated/ambiguous):", unparsed);
fs.writeFileSync("scratch_bond_parse_results.json", JSON.stringify(toWrite));

// Spot sample for manual sanity check
console.log("sample parsed-with-date rows:");
const sampleIds = new Set(toWrite.filter((t) => t.maturityDate).slice(0, 8).map((t) => t.id));
for (const row of rows.rows) {
  if (sampleIds.has(row.id)) {
    const parsed = parseBond(row.holding_name);
    console.log(row.holding_name, "->", JSON.stringify(parsed));
  }
}

await c.end();
