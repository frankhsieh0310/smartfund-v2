// 配息試算 2.0 — 觀察期間配息紀錄完整度檢查（9項審查批次 item 一，2026-11-19）。
//
// 用途：在計算年度配息（annualDistributionTwdPerUnit）之前，先判斷「這12個月觀察期間內
// 實際出現的配息事件數量」，是不是符合「這個商品自己過去的配息頻率」。這是一個「可不可以
// 試算」的門檔，不是用來修正或外推數字——判定不完整時只標「無法試算」，絕不把部分期間的
// 配息數字年化推算出一個完整年度數字。
//
// 為什麼要用過去24個月而不是只看12個月觀察期間本身：單看觀察期間本身沒辦法區分「這商品
// 本來就是年配，剛好這年只配一次」vs「這商品是季配，但這一年漏了兩次該有的配息紀錄」——
// 需要比觀察期間更長的歷史（往前再抓12個月，總共24個月）才能先推算出商品自己的常態配息
// 頻率基準，再拿這個基準回頭檢查觀察期間夠不夠完整。
//
// 頻率推算方式：取24個月窗口內所有（已去重）除息日，依時間排序後計算連續除息日之間的天數
// 間隔，取中位數（用中位數而不是平均數，避免單一次特殊配息——例如除了常態配息外另外加發
// 一次特別股利——把平均值拉歪）。中位數間隔落在哪個區間，就判定是哪種頻率：
//   <= 46天   -> 月配（年度期望次數 12）
//   <= 76天   -> 雙月配（年度期望次數 6）
//   <= 137天  -> 季配（年度期望次數 4）
//   <= 274天  -> 半年配（年度期望次數 2）
//   其他      -> 年配（年度期望次數 1）
// 這幾個門檔是「月配(30.4天)/雙月配(60.8天)/季配(91.3天)/半年配(182.5天)/年配(365天)」這五個
// 名義間隔兩兩之間的中點（45.6/76.0/136.9/273.8，取整數），讓每個中位數間隔落在離它名義值
// 最近的那個頻率桶，是最直覺、最不會偏袒任何一種頻率分類的切法。
//
// 2026-11-19 VERIFIED（對全部367檔TWSE/TPEx ETF的全量試跑）：一開始只設計月/季/半年/年
// 四種頻率（沒有雙月配），結果台股常見的「雙月配」ETF（例如00930永豐ESG低碳高息，間隔
// 中位數剛好60天）被切進了「月配」桶（原本的月/季中點是60.85天，60天< 60.85，剛好落在
// 月配這邊），導致期望值變成12次/年，但它真正的年度配息次數本來就只有6次，整批健康的
// 雙月配ETF會被這個門檔誤判成「觀察期間除息紀錄不完整」。台灣市場的高股息ETF有不少是
// 雙月配（00930、00907等），不是邊緣案例，所以把雙月配獨立出來當第五種頻率，不是四種
// 硬套。
//
// 容忍規則：允許「觀察期間內實際配息事件數」比「推算頻率隱含的年度期望次數」少最多1次，
// 才算通過。理由：除息日常常因為假日、週末、公告時間差，在月曆邊界附近移動個幾天，可能讓
// 剛好卡在觀察期間頭尾的那一次配息被算進去或算不進去，造成期望值跟實際值剛好多1或少1——
// 這是正常的邊界效應，不是真的資料缺漏。選擇「容忍1次」而不是更嚴格的「必須完全對上」或
// 更寬鬆的「容忍2次以上」：完全對上在實務上（尤其月配/季配）幾乎不會每年剛好湊滿，門檔會
// 太容易誤判成「無法試算」；容忍2次以上則會讓真正漏了一整次配息週期的商品（例如季配漏了
// 兩次，一年只看到2次）也被當成可試算，門檔形同虛設。容忍1次剛好只接受「邊界效應」級別的
// 落差，放大到真正缺一整次配息週期的程度就會被擋下來。
//
// 歷史不足24個月時：這裡不發明新規則，直接讓這個門檔「不適用」，交給 engine.ts 既有的
// NEWLY_LISTED_UNDER_ONE_YEAR 規則處理——商品若連12個月觀察期間都不滿，既有規則已經會擋下
// 來；若滿12個月但不滿24個月（無法推算頻率），兩個規則都不適用，直接當成一般商品走後面的
// 計算流程（沒有證據顯示它配息不完整，不能無憑無據地擋）。

export type DistributionFrequency = "MONTHLY" | "BI_MONTHLY" | "QUARTERLY" | "SEMI_ANNUAL" | "ANNUAL";

export const EXPECTED_EVENTS_PER_YEAR: Record<DistributionFrequency, number> = {
  MONTHLY: 12,
  BI_MONTHLY: 6,
  QUARTERLY: 4,
  SEMI_ANNUAL: 2,
  ANNUAL: 1,
};

// 容忍值：允許觀察期間實際配息次數比頻率隱含的期望次數少最多這麼多次（見上方說明）。
export const COMPLETENESS_TOLERANCE_EVENTS = 1;

// 頻率推算需要至少這麼多筆除息日（也就是至少2個間隔）才算有足夠樣本，避免只靠1個間隔
// 就武斷下結論（例如24個月裡只出現2次配息，剛好間隔很接近季配的91天，但樣本太少不可靠）。
const MIN_EX_DATES_FOR_INFERENCE = 3;

function median(sorted: readonly number[]): number {
  const n = sorted.length;
  const mid = Math.floor(n / 2);
  return n % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function daysBetween(a: Date, b: Date): number {
  return Math.round((b.getTime() - a.getTime()) / 86_400_000);
}

export function classifyFrequencyByMedianGapDays(medianGapDays: number): DistributionFrequency {
  if (medianGapDays <= 46) return "MONTHLY";
  if (medianGapDays <= 76) return "BI_MONTHLY";
  if (medianGapDays <= 137) return "QUARTERLY";
  if (medianGapDays <= 274) return "SEMI_ANNUAL";
  return "ANNUAL";
}

/**
 * @param exDatesAsc 24個月窗口內、已去重（同一天只算一次）、依時間升序排列的除息日。
 * @returns 推算不出頻率（樣本不足）時回傳 null。
 */
export function inferDistributionFrequency(exDatesAsc: readonly Date[]): DistributionFrequency | null {
  if (exDatesAsc.length < MIN_EX_DATES_FOR_INFERENCE) return null;
  const gaps: number[] = [];
  for (let i = 1; i < exDatesAsc.length; i++) {
    gaps.push(daysBetween(exDatesAsc[i - 1], exDatesAsc[i]));
  }
  const sortedGaps = [...gaps].sort((a, b) => a - b);
  return classifyFrequencyByMedianGapDays(median(sortedGaps));
}

export type CompletenessGateResult =
  | { applicable: false }
  | {
      applicable: true;
      pass: boolean;
      frequency: DistributionFrequency;
      expectedCount: number;
      actualCount: number;
    };

/**
 * @param hasFullTwentyFourMonthHistory 商品成立日是否早於（觀察期間結束日 - 24個月），也就是
 *   是否真的有滿24個月的歷史可以推算頻率。false 時這個門檔直接「不適用」（見上方說明，交給
 *   既有的新上市規則）。
 * @param last24MonthsExDatesAsc 24個月窗口內、已去重、依時間升序排列的正值配息除息日
 *   （呼叫端必須先用 dedup.ts 的 dedupeByExDate 去重，這裡不重複處理）。
 * @param actualCountInObservationPeriod 12個月觀察期間內（已去重後）的正值配息事件數。
 */
export function checkObservationPeriodCompleteness(
  hasFullTwentyFourMonthHistory: boolean,
  last24MonthsExDatesAsc: readonly Date[],
  actualCountInObservationPeriod: number,
): CompletenessGateResult {
  if (!hasFullTwentyFourMonthHistory) return { applicable: false };
  const frequency = inferDistributionFrequency(last24MonthsExDatesAsc);
  if (!frequency) return { applicable: false };
  const expectedCount = EXPECTED_EVENTS_PER_YEAR[frequency];
  const pass = actualCountInObservationPeriod >= expectedCount - COMPLETENESS_TOLERANCE_EVENTS;
  return { applicable: true, pass, frequency, expectedCount, actualCount: actualCountInObservationPeriod };
}
