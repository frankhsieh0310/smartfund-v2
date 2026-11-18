// 配息試算 2.0 — 觀察期間解析（設計文件「五之1」＋ override F）。
//
// 一律採用「最近 12 個已結束的完整日曆月份」，不是「今天往前 365 天」。例如試算日為
// 2026-11-18 時，觀察期間是 2025-11-01 ～ 2026-10-31（今年 11 月尚未結束，不計入）。

export type ObservationPeriod = {
  start: Date; // 當月 1 日 00:00:00（UTC 當日，避免時區位移影響月份判斷）
  end: Date; // 結束月份最後一天
  startIso: string; // "YYYY-MM-DD"
  endIso: string;
};

function toUtcDate(year: number, monthIndexZeroBased: number, day: number): Date {
  return new Date(Date.UTC(year, monthIndexZeroBased, day));
}

function isoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

export function resolveObservationPeriod(now: Date = new Date()): ObservationPeriod {
  // 「最近 12 個已結束的完整月份」= 上個月的月底，往前推 12 個月的月初。
  const currentYear = now.getUTCFullYear();
  const currentMonth = now.getUTCMonth(); // 0-based
  // 本月月初 (UTC) 減 1 天 = 上個月最後一天
  const endOfLastMonth = new Date(Date.UTC(currentYear, currentMonth, 1) - 1);
  const end = endOfLastMonth;
  const start = toUtcDate(end.getUTCFullYear(), end.getUTCMonth() - 11, 1);
  return { start, end, startIso: isoDate(start), endIso: isoDate(end) };
}

export function yearMonthKey(date: Date): string {
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;
}

// 回傳觀察期間內的 12 個 "YYYY-MM" key，由最舊到最新排序，確保月曆分布一定是 12 格、
// 即使某些月份沒有任何配息事件也要出現在輸出裡（金額顯示 NT$0）。
export function listMonthKeysInPeriod(period: ObservationPeriod): string[] {
  const keys: string[] = [];
  let y = period.start.getUTCFullYear();
  let m = period.start.getUTCMonth();
  for (let i = 0; i < 12; i++) {
    keys.push(`${y}-${String(m + 1).padStart(2, "0")}`);
    m += 1;
    if (m === 12) { m = 0; y += 1; }
  }
  return keys;
}
