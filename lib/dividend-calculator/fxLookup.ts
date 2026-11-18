// 配息試算 2.0 — 歷史匯率查詢（override F）。
//
// 每一筆海外配息事件換算 TWD，一律用「該筆配息除息日」當天適用的匯率（override B：
// 本功能依除息日分桶，匯率查詢基準日也跟著改成除息日，不是設計文件原稿的發放日）；
// 參考本金換算則用「價格/淨值基準日」當天的匯率。查無可靠匯率時回傳 null，呼叫端必須
// 直接判定「無法試算」，不得用鄰近日期隨意估算替代（override F 明文禁止猜測）。
//
// fx_candles.pair_symbol 在這個資料庫裡两個方向都有可能存在（例如 USDTWD 存在但 SEK only
// 以 TWDSEK 存在，TWDZAR 也是反向），所以兩個方向都嘗試；只允許在目標日期「當天或之前」最近
// 7 天內找最新一筆收盤價（容忍假日/週末缺資料），超過 7 天視為查無可靠匯率。
import { Prisma } from "@prisma/client";
import { prisma } from "../prisma.ts";

const LOOKBACK_DAYS = 7;
const INTERVAL = "1d";

export type FxRateLookupResult = {
  rate: string; // decimal string：1 單位 currencyIso 可換多少 TWD
  pairSymbol: string;
  rateDate: string; // 實際取到資料的那一天（ISO date），可能早於要求的日期（lookback容忍假日）
};

async function queryClose(pairSymbol: string, onOrBefore: Date): Promise<{ close: string; date: string } | null> {
  const windowStart = new Date(onOrBefore.getTime() - LOOKBACK_DAYS * 86_400_000);
  // 2026-11-18（使用者實測回報核實，跟ETF收盤價同一類問題）: close::text明確cast，避免
  // $queryRaw把Decimal欄位先轉成JS浮點數再傳回來，出現XX.98999977這種浮點誤差尾數。
  const rows = await prisma.$queryRaw<Array<{ close: string; open_time: Date }>>(
    Prisma.sql`
      SELECT close::text AS close, open_time
      FROM fx_candles
      WHERE pair_symbol = ${pairSymbol}
        AND interval = ${INTERVAL}
        AND open_time >= ${windowStart}
        AND open_time <= ${onOrBefore}
        AND close IS NOT NULL
      ORDER BY open_time DESC
      LIMIT 1
    `,
  );
  const row = rows[0];
  if (!row) return null;
  return { close: String(row.close), date: new Date(row.open_time).toISOString().slice(0, 10) };
}

/** 回傳「1 單位 currencyIso 換多少 TWD」的歷史匯率，查無資料回傳 null。 */
export async function getHistoricalTwdRate(currencyIso: string, date: Date): Promise<FxRateLookupResult | null> {
  if (currencyIso === "TWD") {
    return { rate: "1", pairSymbol: "TWDTWD", rateDate: date.toISOString().slice(0, 10) };
  }
  const direct = `${currencyIso}TWD`;
  const directRow = await queryClose(direct, date);
  if (directRow) {
    return { rate: directRow.close, pairSymbol: direct, rateDate: directRow.date };
  }
  const inverse = `TWD${currencyIso}`;
  const inverseRow = await queryClose(inverse, date);
  if (inverseRow) {
    const rate = new Prisma.Decimal(1).dividedBy(new Prisma.Decimal(inverseRow.close));
    return { rate: rate.toString(), pairSymbol: inverse, rateDate: inverseRow.date };
  }
  return null;
}
