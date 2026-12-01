// 2026-10-21（14點任務第7項）: App的投資日曆（src/calendar/service.ts getCalendarEvents）呼叫
// /api/calendar/events，但這個路由從來沒有被建立過，一直回404。這裡用既有、真實的資料建立它。
// VERIFIED：Prisma 的 Distribution model（map="distributions"）目前是0筆的死表，真正的資料在
// etf_distribution_events（ETF，ex_date/payment_date，announcement_date目前全部是NULL，從未
// 填過，所以DIVIDEND_EX_ANNOUNCED沒有真實資料來源可以畫，不捏造）跟
// fund_distribution_observations（FUND，127萬筆，ex_date/pay_date都有真實資料），兩個都用raw
// SQL直接查這兩張既有的表。ETF_HOLDINGS_UPDATE / FUND_HOLDINGS_UPDATE 來自 holdings 表的
// as_of_date（持股資料實際更新到哪一天，不是臆測的「下次更新時間」）。FUND_REPORT（基金月報）
// 目前沒有對應的真實資料來源，同樣不產生假事件。
import { prisma } from '@/lib/prisma';

const corsHeaders = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, OPTIONS' };
export function OPTIONS() { return new Response(null, { status: 204, headers: corsHeaders }); }

type Scope = 'PORTFOLIO' | 'WATCHLIST';
type Item = { assetType: 'ETF' | 'FUND' | 'STOCK'; assetId: string; scopes: Scope[] };

function parseItems(raw: string | null): Item[] {
  if (!raw) return [];
  return raw.split(',').filter(Boolean).map((entry) => {
    const [assetType, assetId, scopeChars] = entry.split(':');
    const scopes: Scope[] = [...(scopeChars ?? '')].map((c) => (c === 'P' ? 'PORTFOLIO' : 'WATCHLIST'));
    return { assetType: assetType as 'ETF' | 'FUND' | 'STOCK', assetId: decodeURIComponent(assetId ?? ''), scopes };
  }).filter((i) => (i.assetType === 'ETF' || i.assetType === 'FUND' || i.assetType === 'STOCK') && i.assetId);
}

function monthRange(month: string): { start: Date; end: Date } {
  const [y, m] = month.split('-').map(Number);
  return { start: new Date(Date.UTC(y, m - 1, 1)), end: new Date(Date.UTC(y, m, 1)) };
}

export async function GET(request: Request) {
  const url = new URL(request.url);
  const month = url.searchParams.get('month');
  if (!month || !/^\d{4}-\d{2}$/.test(month)) return Response.json({ error: 'month must be YYYY-MM' }, { status: 400, headers: corsHeaders });
  const items = parseItems(url.searchParams.get('items'));
  const { start, end } = monthRange(month);

  if (items.length === 0) return Response.json({ ok: true, month, eventCount: 0, events: [] }, { headers: { ...corsHeaders, 'Cache-Control': 'private, max-age=60' } });

  // 2026-10-22（使用者核准，一.2功能篩選）: items是由呼叫端（App）直接傳入的assetType:assetId，
  // 這支route本身不會「發現」新資產，但沒有限制傳入的id一定要是四類核心母體——加上
  // tw_purchasable_classification APPROVED篩選，避免有範圍外id被直接傳進來查到日曆事件。
  const rawEtfIds = items.filter((i) => i.assetType === 'ETF').map((i) => i.assetId);
  const rawFundIds = items.filter((i) => i.assetType === 'FUND').map((i) => i.assetId);
  const approvedIds = (rawEtfIds.length || rawFundIds.length)
    ? await prisma.$queryRawUnsafe<{ asset_type: string; asset_id: string }[]>(
        `SELECT asset_type, asset_id FROM tw_purchasable_classification
         WHERE status='APPROVED' AND ((asset_type='ETF' AND asset_id=ANY($1::text[])) OR (asset_type='FUND' AND asset_id=ANY($2::text[])))`,
        rawEtfIds, rawFundIds,
      )
    : [];
  const approvedEtfSet = new Set(approvedIds.filter((r) => r.asset_type === 'ETF').map((r) => r.asset_id));
  const approvedFundSet = new Set(approvedIds.filter((r) => r.asset_type === 'FUND').map((r) => r.asset_id));
  const etfIds = rawEtfIds.filter((id) => approvedEtfSet.has(id));
  const fundIds = rawFundIds.filter((id) => approvedFundSet.has(id));
  // 2026-12-01（功能與數據完整度總盤點 第12項）: 個股沒有tw_purchasable_classification這種
  // 「台灣可購買分類」概念（那張表本來就只收錄ETF/FUND，查過是0筆STOCK），改用stocks表本身的
  // is_active篩選，防止外部傳入亂給的id查到日曆事件，不是省略驗證。
  const rawStockIds = items.filter((i) => i.assetType === 'STOCK').map((i) => i.assetId);
  const activeStocks = rawStockIds.length
    ? await prisma.$queryRawUnsafe<{ id: string }[]>(`SELECT id FROM stocks WHERE is_active = true AND id = ANY($1::text[])`, rawStockIds)
    : [];
  const activeStockSet = new Set(activeStocks.map((r) => r.id));
  const stockIds = rawStockIds.filter((id) => activeStockSet.has(id));
  const scopesFor = (assetType: 'ETF' | 'FUND' | 'STOCK', assetId: string) => items.find((i) => i.assetType === assetType && i.assetId === assetId)?.scopes ?? [];

  // 2026-11-13 使用者回報核實：ETF/基金每個交易日都有新的持股快照，ETF_HOLDINGS_UPDATE／
  // FUND_HOLDINGS_UPDATE事件原本對每一個這種日期都畫一格「ETF 持股更新」，等於幾乎每個交易日
  // 都有一個對使用者沒有實際意義的事件，蓋掉真正該關心的除息/發放日。拿掉這兩種事件的查詢與
  // 產生，只保留使用者真正在意的配息事件（除息日/領息日；除權息預告因為announcement_date
  // 從未填值，仍然誠實不產生）。
  const [etfDistributions, fundDistributions, stockDistributions, etfNames, fundNames, stockNames] = await Promise.all([
    etfIds.length ? prisma.$queryRawUnsafe<{ etf_id: string; ex_date: Date; payment_date: Date | null; amount: string; currency: string }[]>(
      `SELECT etf_id, ex_date, payment_date, amount, currency FROM etf_distribution_events WHERE etf_id = ANY($1::text[]) AND (ex_date >= $2 AND ex_date < $3 OR payment_date >= $2 AND payment_date < $3)`,
      etfIds, start, end,
    ) : [],
    fundIds.length ? prisma.$queryRawUnsafe<{ fund_id: string; ex_date: Date; pay_date: Date | null; distribution_amount: string; distribution_currency: string }[]>(
      `SELECT fund_id, ex_date, pay_date, distribution_amount, distribution_currency FROM fund_distribution_observations WHERE fund_id = ANY($1::text[]) AND (ex_date >= $2 AND ex_date < $3 OR pay_date >= $2 AND pay_date < $3)`,
      fundIds, start, end,
    ) : [],
    // 2026-12-01（功能與數據完整度總盤點 第12項）: stock_distribution_events只有ex_date（沒有
    // 像ETF那樣另外記payment_date），跟既有ETF/FUND不同不是遺漏，是這張新表的disclosure來源
    // （Yahoo chart events=div）本身只給除息日。
    stockIds.length ? prisma.$queryRawUnsafe<{ stock_id: string; ex_date: Date; amount: string; currency: string }[]>(
      `SELECT stock_id, ex_date, amount, currency FROM stock_distribution_events WHERE stock_id = ANY($1::text[]) AND ex_date >= $2 AND ex_date < $3`,
      stockIds, start, end,
    ).catch(() => []) : [], // 表還沒建好時（SQL提案核准前）不要讓整個日曆API噴錯
    etfIds.length ? prisma.etf.findMany({ where: { id: { in: etfIds } }, select: { id: true, code: true, name: true } }) : [],
    fundIds.length ? prisma.fund.findMany({ where: { id: { in: fundIds } }, select: { id: true, code: true, name: true } }) : [],
    stockIds.length ? prisma.$queryRawUnsafe<{ id: string; ticker: string; company_name: string | null }[]>(
      `SELECT id, ticker, company_name FROM stocks WHERE id = ANY($1::text[])`, stockIds,
    ) : [],
  ]);
  const etfNameById = new Map(etfNames.map((e) => [e.id, e]));
  const fundNameById = new Map(fundNames.map((f) => [f.id, f]));
  const stockNameById = new Map(stockNames.map((s) => [s.id, s]));

  const events: Array<{ date: string; type: string; assetType: 'ETF' | 'FUND' | 'STOCK'; assetId: string; name: string | null; ticker: string | null; scopes: Scope[]; amount: number | null; currency: string | null }> = [];

  for (const d of etfDistributions) {
    const ref = etfNameById.get(d.etf_id);
    const scopes = scopesFor('ETF', d.etf_id);
    if (!scopes.length) continue;
    if (d.ex_date >= start && d.ex_date < end) events.push({ date: d.ex_date.toISOString().slice(0, 10), type: 'DIVIDEND_EX', assetType: 'ETF', assetId: d.etf_id, name: ref?.name ?? null, ticker: ref?.code ?? null, scopes, amount: Number(d.amount), currency: d.currency });
    if (d.payment_date && d.payment_date >= start && d.payment_date < end) events.push({ date: d.payment_date.toISOString().slice(0, 10), type: 'DIVIDEND_PAY', assetType: 'ETF', assetId: d.etf_id, name: ref?.name ?? null, ticker: ref?.code ?? null, scopes, amount: Number(d.amount), currency: d.currency });
  }
  for (const d of fundDistributions) {
    const ref = fundNameById.get(d.fund_id);
    const scopes = scopesFor('FUND', d.fund_id);
    if (!scopes.length) continue;
    if (d.ex_date >= start && d.ex_date < end) events.push({ date: d.ex_date.toISOString().slice(0, 10), type: 'DIVIDEND_EX', assetType: 'FUND', assetId: d.fund_id, name: ref?.name ?? null, ticker: ref?.code ?? null, scopes, amount: Number(d.distribution_amount), currency: d.distribution_currency });
    if (d.pay_date && d.pay_date >= start && d.pay_date < end) events.push({ date: d.pay_date.toISOString().slice(0, 10), type: 'DIVIDEND_PAY', assetType: 'FUND', assetId: d.fund_id, name: ref?.name ?? null, ticker: ref?.code ?? null, scopes, amount: Number(d.distribution_amount), currency: d.distribution_currency });
  }
  for (const d of stockDistributions) {
    const ref = stockNameById.get(d.stock_id);
    const scopes = scopesFor('STOCK', d.stock_id);
    if (!scopes.length) continue;
    if (d.ex_date >= start && d.ex_date < end) events.push({ date: d.ex_date.toISOString().slice(0, 10), type: 'DIVIDEND_EX', assetType: 'STOCK', assetId: d.stock_id, name: ref?.company_name ?? null, ticker: ref?.ticker ?? null, scopes, amount: Number(d.amount), currency: d.currency });
  }
  events.sort((a, b) => a.date.localeCompare(b.date));

  return Response.json({ ok: true, month, eventCount: events.length, events }, { headers: { ...corsHeaders, 'Cache-Control': 'private, max-age=60' } });
}
