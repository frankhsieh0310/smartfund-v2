-- 只清除這次重算過的 16 檔 ETF 相關的反查快取（reverse_single_ticker_cache），
-- 範圍限定在這些商品目前實際持有的股票代號（直接查 reverse_current_positions，
-- 不是寫死的清單，反映目前真實持有範圍），包含 2330 等範例。
-- 部署前執行，執行後這些股票的反查結果會改成下一次即時查詢，快取排程會自然重新算好。

DELETE FROM reverse_single_ticker_cache
WHERE ticker IN (
  SELECT DISTINCT ticker
  FROM reverse_current_positions
  WHERE product_key = ANY(ARRAY[
    'ETF:TW:00904','ETF:TW:00919','ETF:TW:00934','ETF:TW:00985A','ETF:TW:00999A',
    'ETF:TW:00992A','ETF:TW:00415A','ETF:TW:00416A','ETF:TW:00404A','ETF:TW:00412A',
    'ETF:TW:00418A','ETF:TW:0050','ETF:TW:0051','ETF:TW:0056','ETF:TW:00988A','ETF:TW:00996A'
  ]::text[])
  AND ticker IS NOT NULL
);
