// 配息試算 2.0 — 基金累積／配息型分類（override D）。
//
// 完全沒有 fund_distribution_observations 紀錄的基金，distribution_freq 欄位又全部是 NULL
// （2026-11-18 資料盤點 VERIFIED），沒辦法用資料庫欄位分辨「本來就不配息」vs「缺資料」，只能
// 從基金名稱判斷。這裡延用 lib/holdings-alt-source/domesticYahooMappingBackfill.ts 裡
// `inferDistType()` 既有的中文關鍵字判斷規則（累積/不配息 vs 配息/月配/季配/分配/雙月配/年配），
// 避免重新發明一套不一致的字串比對；另外依 override D 的指示，加入英文級別常見標記
// （Acc/acc、Dis/dis、Mdis、Qdis）作為判斷依據的補充。
//
// 分類結果只有三種：
//   ACCUMULATING — 判定為累積型，候選清單階段整檔排除，不計入配息試算候選（不是「不可試算」，
//                  是「不適用」，類似不會讓使用者對純成長型基金做配息試算）。
//   DISTRIBUTING — 判定為配息型但零配息紀錄，顯示「尚無配息紀錄，暫無法試算」，仍留在候選清單。
//   UNKNOWN      — 名稱無法判斷。依 override D 的指示，預設歸入 DISTRIBUTING-no-records 這個
//                  「更保守、資訊量更大」的桶（讓使用者看到商品、但標示無法試算），而不是直接
//                  排除讓使用者完全看不到這個商品存在。呼叫端應統計這個桶的數量並在報告中揭露。
import type { FundDistributionClass } from "./types.ts";

const ACCUMULATING_PATTERN = /(不配息|累積|[Aa]cc\b|[Aa]ccumulat)/;
const DISTRIBUTING_PATTERN = /(配息|月配|季配|分配|雙月配|年配|半年配|[Dd]is\b|[Mm]dis\b|[Qq]dis\b|[Aa]dis\b)/;

export function classifyFundDistributionType(name: string): FundDistributionClass {
  if (ACCUMULATING_PATTERN.test(name)) return "ACCUMULATING";
  if (DISTRIBUTING_PATTERN.test(name)) return "DISTRIBUTING";
  return "UNKNOWN";
}

// override D 指定：UNKNOWN 一律歸入「配息型但零配息紀錄」這個較保守的預設桶。
export function resolveDistributionClassForZeroRecordFund(name: string): "ACCUMULATING" | "DISTRIBUTING" {
  const classified = classifyFundDistributionType(name);
  return classified === "ACCUMULATING" ? "ACCUMULATING" : "DISTRIBUTING";
}
