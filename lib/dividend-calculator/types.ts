// 配息試算 2.0 — 共用型別定義。
//
// 依 review-output/2026-11-18_全球投資夥伴_配息試算2.0_ChatGPT設計.md 的
// `DividendSimulation` 起草，並套用同一份 review-output 底下
// 2026-11-18_dividend_calc_backend_report.md 記錄的 AUTHORITATIVE OVERRIDES 調整：
//   - 每筆配息事件同時保留「除息日」與「發放日」兩個欄位，且各自標明來源是否真的提供
//     （不得用除息日回推發放日，也不得把除息日當發放日用）。
//   - 月曆分布一律依「除息日」分桶，不是發放日。
//   - 不使用「入帳」「入帳月份」「領到」等字樣（這些欄位/文案刻意不這樣命名）。
//   - 任何本程式計算出的數字都要能標示 "本程式計算"；忠實保留來源原文精度的數字另外標示
//     來源名稱＋資料日期。

export type ProductType = "ETF" | "FUND";

// 这裡的「ACCUMULATING」代表「此級別不配息」，在搜尋/候選清單階段應整檔排除，不會進入
// 計算流程；「DISTRIBUTING」代表配息型但可能缺配息紀錄；「UNKNOWN」代表無法從名稱判斷。
export type FundDistributionClass = "ACCUMULATING" | "DISTRIBUTING" | "UNKNOWN";

export type UnavailableReason =
  | "NO_POSITIVE_DISTRIBUTION_IN_PERIOD"
  | "NEWLY_LISTED_UNDER_ONE_YEAR"
  | "MISSING_PRICE_OR_NAV"
  | "FX_RATE_UNAVAILABLE"
  | "SUSPECTED_SPLIT_OR_UNIT_ADJUSTMENT"
  | "DISTRIBUTING_FUND_NO_RECORDS"
  | "CURRENCY_INCONSISTENT"
  | "SOURCE_UNAVAILABLE"
  // 2026-11-19（9項審查批次 item 一，資料完整度）：商品自己過去24個月的除息間隔推算出來的
  // 配息頻率（月配/季配/半年配/年配），跟觀察期間內實際配息事件數量不符（超過1次容忍值）
  // 時使用。見 completenessCheck.ts 的詳細說明；這是「可用性門檔」，不是用來修正或外推數字，
  // 不可跟既有任何原因重疊共用。
  | "OBSERVATION_PERIOD_DISTRIBUTION_INCOMPLETE"
  // 2026-11-19（ChatGPT第二次審查item二，使用者核准定案）：同一商品、同一除息日的重複配息
  // 紀錄，幣別不同，或金額不同且四捨五入到較粗那筆的小數位數後仍不相等（見dedup.ts的
  // resolveDistributionEventsByExDate），不可以自己挑一筆用，整個商品直接判定無法試算。
  | "DISTRIBUTION_SOURCE_CONFLICT";

// 文案定稿 — 逐字對應 override C 的固定文案，以及設計文件畫面 9（無法試算）＋計算規則章節
// 列出的各項缺資料原因；DISTRIBUTING_FUND_NO_RECORDS、SUSPECTED_SPLIT_OR_UNIT_ADJUSTMENT
// 的文字是 override D / override C 指定的逐字文案，不得改寫。
export const UNAVAILABLE_REASON_TEXT: Record<UnavailableReason, string> = {
  NO_POSITIVE_DISTRIBUTION_IN_PERIOD: "觀察期間內沒有正的現金配息紀錄，暫無法試算",
  NEWLY_LISTED_UNDER_ONE_YEAR: "商品成立未滿完整觀察期間，暫無法試算",
  MISSING_PRICE_OR_NAV: "尚未取得最新價格／淨值，暫無法試算",
  FX_RATE_UNAVAILABLE: "配息資料所需匯率暫時無法取得，暫無法試算",
  SUSPECTED_SPLIT_OR_UNIT_ADJUSTMENT: "期間內疑似股票分割或單位調整，暫無法試算",
  DISTRIBUTING_FUND_NO_RECORDS: "尚無配息紀錄，暫無法試算",
  CURRENCY_INCONSISTENT: "配息資料幣別不一致，暫無法試算",
  SOURCE_UNAVAILABLE: "資料來源暫時無法使用，暫無法試算",
  OBSERVATION_PERIOD_DISTRIBUTION_INCOMPLETE: "觀察期間除息紀錄不完整",
  // 使用者逐字核准定案的文案，不得改寫。
  DISTRIBUTION_SOURCE_CONFLICT: "同一除息日的配息資料來源不一致，暫無法試算",
};

export const ACCUMULATING_FUND_TEXT = "此級別不配息";

export type FxConversionDetail = {
  pairSymbol: string;
  rate: string; // decimal string, "本程式計算" 用途的換算匯率
  rateDate: string; // ISO date — 觀察期間內已除息的現金配息事件用除息日；參考本金用價格/淨值基準日
  source: string; // 固定 "fx_candles"（本資料庫既有歷史匯率表）
};

export type DistributionEventDetail = {
  eventId: string;
  // 來源是否真的提供這個日期；没有提供就是 null，絕不回推估算。
  exDate: string | null;
  paymentDate: string | null;
  amountPerUnit: string; // 保留來源原文精度
  originalCurrency: string; // 來源原文幣別字串（可能是中文幣別名稱，正規化前）
  currencyIso: string; // 本程式計算時使用的 ISO 幣別碼
  currencyWasNormalized: boolean;
  source: string;
  sourceUrl: string | null;
  fx: FxConversionDetail | null; // null 代表原幣已是 TWD，不需要換算
  amountTwd: string | null; // 本程式計算：換算為 TWD 後的每股/單位配息
};

export type CalculationStatus = "calculable" | "unavailable" | "excluded";

export type ProductCalculationResult = {
  productId: string;
  productType: ProductType;
  name: string;
  currency: string;
  status: CalculationStatus;
  unavailableReason: UnavailableReason | null;
  unavailableReasonText: string | null;
  excludedReasonText: string | null; // 僅 status === "excluded" 時有值（例如「此級別不配息」）
  priceOrNav: string | null;
  priceOrNavLabel: "收盤價" | "淨值" | null; // override F：基金一律標「淨值」，不可稱「收盤價」
  priceDate: string | null;
  priceSource: string | null;
  priceFx: FxConversionDetail | null; // 參考本金換算用的匯率（若為外幣商品）
  periodStart: string;
  periodEnd: string;
  distributions: DistributionEventDetail[];
  annualDistributionTwdPerUnit: string | null; // 本程式計算：期間每股/單位配息合計（已換算TWD）
  requiredUnits: string | null; // 本程式計算：向上取整
  requiredUnitsPrecision: "INTEGER" | "THREE_DECIMALS"; // ETF=整股, FUND=3位小數
  requiredCapitalTwd: string | null; // 本程式計算
  goalTwd: string;
  achievedAnnualDistributionTwd: string | null; // 本程式計算：依取整後單位數換算的實際歷史年度配息
  suspectedSplit: {
    flagged: boolean;
    asOfDate: string | null;
    note: string; // 固定文案
  };
};

export type MonthlyProductBreakdown = {
  productId: string;
  amountTwd: string; // 本程式計算
  events: Array<{ eventId: string; exDate: string; amountTwd: string }>;
};

export type MonthlyTotal = {
  yearMonth: string; // "YYYY-MM"，依除息日分桶
  amountTwd: string; // 本程式計算
  productBreakdown: MonthlyProductBreakdown[];
};

export type AllocationInput = {
  productId: string;
  percent: string; // decimal string, 0~100
};

export type PortfolioCalculationResult = {
  goalTwd: string;
  periodStart: string;
  periodEnd: string;
  products: ProductCalculationResult[];
  allocations: AllocationInput[];
  allocationSumPercent: string;
  allocationComplete: boolean; // true 僅當總和精確等於 100
  monthlyTotals: MonthlyTotal[];
  totalCapitalTwd: string | null;
  calculatedAnnualDistributionTwd: string | null; // 本程式計算：依歷史紀錄換算
  calculatedAt: string;
};
