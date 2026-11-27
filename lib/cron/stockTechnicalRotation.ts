// 2026-11-27（使用者核准，第三次核正：避免單一持續失敗的市場拖累其他15個市場）：把
// stock-technical-daily-global route.ts裡「輪到誰、要不要重試、要不要放棄」的純邏輯抽出來，
// 跟實際的DB讀寫（production_scheduler_checkpoints/production_scheduler_failures）分開——
// 這裡只操作傳入的in-memory狀態，不碰Prisma，方便直接模擬「某市場連續失敗很多次」這種場景
// 跑單元測試，不需要真的連資料庫或mock Prisma。route.ts負責把這裡算出的決策寫回DB。
export const MAX_CONSECUTIVE_ATTEMPTS = 3; // 第一次 + 最多2次重試

/** 輪到哪個市場：固定順序(markets陣列)往後推進一位，wrap回第一個。lastCompletedMarket=null
 * 代表還沒有任何市場成功完成過(或剛初始化)，從第一個開始。 */
export function pickNextMarket(markets: readonly string[], lastCompletedMarket: string | null): string {
  if (markets.length === 0) throw new Error("EMPTY_MARKET_LIST");
  const lastIdx = lastCompletedMarket ? markets.indexOf(lastCompletedMarket) : -1;
  return markets[(lastIdx + 1) % markets.length];
}

export type RotationOutcome = {
  /** true：這次(失敗後)已經用完重試額度，應該推進到下一個市場；成功的情況一律視為「可以推進」。 */
  shouldAdvance: boolean;
  /** 這個市場目前連續失敗了幾次(成功則視為0，呼叫端應該清掉失敗紀錄)。 */
  consecutiveFailures: number;
};

/** 處理完一個市場後，根據這次是否成功、以及這個市場目前已經連續失敗幾次，決定要不要推進輪轉。
 * previousConsecutiveFailures是DB裡目前記錄的失敗次數(還沒加上這次)。 */
export function decideRotationOutcome(
  succeeded: boolean,
  previousConsecutiveFailures: number,
  maxAttempts: number = MAX_CONSECUTIVE_ATTEMPTS,
): RotationOutcome {
  if (succeeded) return { shouldAdvance: true, consecutiveFailures: 0 };
  const consecutiveFailures = previousConsecutiveFailures + 1;
  return { shouldAdvance: consecutiveFailures >= maxAttempts, consecutiveFailures };
}
