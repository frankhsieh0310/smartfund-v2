-- 主動式ETF追蹤頁預先算好快取用的資料表（部署前執行一次即可）。
-- 跟 reverse_single_ticker_cache 同一個模式：排程 best-effort 整批重算，
-- App 一律先讀快取，缺快取才退回即時計算，不會因為這張表而擋住既有功能。

CREATE TABLE IF NOT EXISTS active_etf_daily_changes_cache (
  id INT PRIMARY KEY DEFAULT 1,
  computed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  result JSONB NOT NULL
);
