// 2026-12-15 第十五輪（使用者核准，甲案）: 複委託美股ETF顯示層標示。只在顯示層組字串，不改
// etfs.name/name_en 原始名稱。範圍=美國正常掛牌ETF（沿用 lib/tw-purchasable/classify.ts 的
// US_EXCHANGES 清單），全部標「（複委託）」；tw_purchasable_classification.source 開頭是
// QUALIFIED_INVESTOR_ONLY: 的（槓桿>2倍正向/>1倍反向、虛擬資產現貨期貨），額外標「限符合資格投資人」。
export const US_ETF_EXCHANGES = ["NYSE", "NYSEArca", "NYSE American", "NasdaqGM", "Nasdaq GIDS", "Cboe US"];

export function buildUsEtfDisplaySuffix(exchange: string | null | undefined, classificationSource: string | null | undefined): string {
  if (!exchange || !US_ETF_EXCHANGES.includes(exchange)) return "";
  const qualifiedOnly = classificationSource?.startsWith("QUALIFIED_INVESTOR_ONLY:") ?? false;
  return qualifiedOnly ? "（複委託・限符合資格投資人）" : "（複委託）";
}

export function appendUsEtfDisplaySuffix(name: string, exchange: string | null | undefined, classificationSource: string | null | undefined): string {
  const suffix = buildUsEtfDisplaySuffix(exchange, classificationSource);
  return suffix ? `${name}${suffix}` : name;
}
