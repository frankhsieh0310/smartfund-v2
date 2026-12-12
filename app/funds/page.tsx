import Link from "next/link";

import { getFundFilterOptions, getFundList, type FundListQuery } from "@/lib/data-platform/web/fundService";
import { formatCurrencyZh } from "@/lib/web/financial-format";

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

const first = (value: string | string[] | undefined) => Array.isArray(value) ? value[0] : value;
const positiveInt = (value: string | undefined, fallback: number) => {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
};
const display = (value: string | null | undefined, fallback = "資料未提供") => value?.trim() || fallback;
const dateLabel = (value: string | null) => value ? new Intl.DateTimeFormat("zh-TW", { dateStyle: "medium", timeZone: "UTC" }).format(new Date(value)) : "—";
const numberLabel = (value: number | null, digits = 2) => value === null ? "—" : new Intl.NumberFormat("zh-TW", { maximumFractionDigits: digits }).format(value);
const percentLabel = (value: number | null) => value === null ? "—" : `${value > 0 ? "+" : ""}${value.toFixed(2)}%`;

const asHref = (current: URLSearchParams, changes: Record<string, string | number | null>) => {
  const next = new URLSearchParams(current);
  for (const [key, value] of Object.entries(changes)) {
    if (value === null || value === "") next.delete(key);
    else next.set(key, String(value));
  }
  return `/funds${next.size ? `?${next.toString()}` : ""}`;
};

export default async function FundsPage({ searchParams }: { searchParams: SearchParams }) {
  const raw = await searchParams;
  const query = first(raw.q)?.trim() || undefined;
  const company = first(raw.company)?.trim() || undefined;
  const currency = first(raw.currency)?.trim() || undefined;
  const category = first(raw.category)?.trim() || undefined;
  const risk = positiveInt(first(raw.risk), 0) || undefined;
  const page = positiveInt(first(raw.page), 1);
  const requestedSize = positiveInt(first(raw.pageSize), 50);
  const pageSize = Math.min(requestedSize, 200);
  const sortValue = first(raw.sort);
  const sort: FundListQuery["sort"] = sortValue === "latestNavDate" || sortValue === "performance1Y" ? sortValue : "name";
  const direction: FundListQuery["direction"] = first(raw.direction) === "desc" ? "desc" : "asc";
  const current = new URLSearchParams();
  for (const [key, value] of Object.entries(raw)) {
    const normalized = first(value);
    if (normalized) current.set(key, normalized);
  }

  let result: Awaited<ReturnType<typeof getFundList>> | null = null;
  let options: Awaited<ReturnType<typeof getFundFilterOptions>> = { companies: [], currencies: [], categories: [], riskLevels: [] };
  let loadError = false;
  try {
    [result, options] = await Promise.all([
      getFundList({ query, company, currency, category, riskLevel: risk, sort, direction, page, pageSize }),
      getFundFilterOptions(),
    ]);
  } catch {
    loadError = true;
  }

  // 2026-10-14 QA round-4 fix: same bug as app/etf/page.tsx -- filtering by publicReady here
  // silently hid rows from the exact page `pagination.total` says should be there. Each row already
  // renders its own honest freshness badge (<Status value={fund.freshnessStatus}/> below), which is
  // the intended way to surface a stale/incomplete row, not hiding it outright.
  // 2026-11-07（使用者核准定案，「淨值未公開」）: 依績效/NAV日期排序時，淨值未公開的基金（含從
  // 未申報過）排在這一頁的最後——跟既有「資料不足」排在最後的處理一致。DB層排序（getFundList的
  // orderBy）目前還是照latestNav/return1y的舊快取值排，套用nav_disclosed migration前無法在DB層
  // 完全跨頁排到最後，這裡先在目前這一頁內做穩定重排，migration套用後DB層排序會自動補齊跨頁的
  // 排序正確性，這裡的重排邏輯不受影響、保留著當雙重保障。
  const rows = sort === "name" ? result?.data ?? [] : [...(result?.data ?? [])].sort((a, b) => (a.navDisclosed === b.navDisclosed ? 0 : a.navDisclosed ? -1 : 1));
  const pagination = result?.pagination;
  const hasFilters = Boolean(query || company || currency || category || risk);

  return (
    <main className="min-h-screen bg-[#040a18] px-4 pb-20 pt-28 text-white sm:px-6">
      <header className="fixed inset-x-0 top-0 z-50 border-b border-white/[0.08] bg-[#040a18]/90 backdrop-blur-xl">
        <div className="mx-auto flex h-20 max-w-[1700px] items-center justify-between px-4 sm:px-10">
          <Link href="/" className="shrink-0">
            <div className="text-[26px] font-black leading-none text-white">Smart<span className="text-[#F5B700]">Match</span></div>
            <div className="mt-1 text-[10px] text-slate-500">全球投資研究平台</div>
          </Link>
          <nav className="hidden items-center gap-7 text-[14px] font-semibold text-slate-300 lg:flex">
            <Link href="/" className="transition-colors hover:text-white">市場總覽</Link>
            <Link href="/etf" className="transition-colors hover:text-white">ETF</Link>
            <Link href="/funds" className="text-[#F5B700]">基金</Link>
            <Link href="/compare" className="transition-colors hover:text-white">比較</Link>
            <Link href="/rankings" className="transition-colors hover:text-white">排行榜</Link>
          </nav>
          <Link href="/search" className="rounded-lg border border-white/20 px-4 py-2 text-[13px] font-semibold text-slate-200 transition-colors hover:bg-white/[0.06]">搜尋</Link>
        </div>
      </header>

      <div className="mx-auto max-w-[1600px]">
        <section className="mb-8">
          <div className="mb-3 flex flex-wrap items-center gap-2 text-[11px] font-bold tracking-[0.18em] text-[#F5B700]">
            <span>全球基金正式資料</span>
            <span className="rounded-full border border-[#F5B700]/25 bg-[#F5B700]/10 px-2 py-1 tracking-normal">級別資料部分涵蓋</span>
          </div>
          <h1 className="text-3xl font-black tracking-tight sm:text-[42px]">全球基金探索</h1>
          <p className="mt-3 max-w-3xl text-sm leading-7 text-slate-400 sm:text-base">搜尋與篩選 SmartMatch canonical database 中的基金。資料依官方或已驗證來源呈現，未提供欄位保持空白。</p>
        </section>

        <form action="/funds" className="mb-5 grid gap-3 rounded-2xl border border-white/[0.09] bg-white/[0.025] p-4 md:grid-cols-2 xl:grid-cols-6">
          <label className="xl:col-span-2">
            <span className="mb-1.5 block text-[11px] font-semibold text-slate-500">關鍵字</span>
            <input name="q" defaultValue={query} placeholder="基金名稱、代碼、ISIN 或公司" className="w-full rounded-lg border border-white/15 bg-[#071020] px-3 py-2.5 text-sm outline-none placeholder:text-slate-600 focus:border-[#F5B700]" />
          </label>
          <FilterSelect name="company" label="基金公司" value={company} options={options.companies} />
          <FilterSelect name="currency" label="幣別" value={currency} options={options.currencies} />
          <FilterSelect name="category" label="資產類別" value={category} options={options.categories} />
          <label>
            <span className="mb-1.5 block text-[11px] font-semibold text-slate-500">風險等級</span>
            <select name="risk" defaultValue={risk ?? ""} className="w-full rounded-lg border border-white/15 bg-[#071020] px-3 py-2.5 text-sm outline-none focus:border-[#F5B700]">
              <option value="">全部</option>
              {options.riskLevels.map((value) => <option key={value} value={value}>風險等級 {value}</option>)}
            </select>
          </label>
          <input type="hidden" name="sort" value={sort} />
          <input type="hidden" name="direction" value={direction} />
          <input type="hidden" name="pageSize" value={pageSize} />
          <div className="flex items-end gap-2 xl:col-start-6">
            <button className="flex-1 rounded-lg bg-[#F5B700] px-4 py-2.5 text-sm font-bold text-[#0B1220] hover:bg-[#ffd13a]">套用</button>
            {hasFilters && <Link href="/funds" className="rounded-lg border border-white/15 px-4 py-2.5 text-sm text-slate-300 hover:bg-white/[0.05]">清除</Link>}
          </div>
        </form>

        <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
          <div className="text-xs text-slate-500">
            {loadError ? "正式資料暫時無法讀取" : `共 ${pagination?.total.toLocaleString("zh-TW") ?? 0} 檔基金 · 第 ${pagination?.page ?? page} 頁`}
          </div>
          <div className="flex items-center gap-2 text-xs">
            <span className="text-slate-600">排序</span>
            <SortLink current={current} active={sort === "name"} field="name" direction={sort === "name" && direction === "asc" ? "desc" : "asc"}>名稱</SortLink>
            <SortLink current={current} active={sort === "latestNavDate"} field="latestNavDate" direction={sort === "latestNavDate" && direction === "desc" ? "asc" : "desc"}>NAV 日期</SortLink>
            <SortLink current={current} active={sort === "performance1Y"} field="performance1Y" direction={sort === "performance1Y" && direction === "desc" ? "asc" : "desc"}>1Y NAV 報酬</SortLink>
          </div>
        </div>

        <section className="overflow-hidden rounded-2xl border border-white/[0.09] bg-white/[0.02]">
          {loadError ? (
            <EmptyState title="基金資料暫時無法讀取" description="正式資料服務目前未回應，請稍後再試。頁面不會改用靜態或模擬資料。" />
          ) : rows.length === 0 ? (
            <EmptyState title="找不到符合條件的基金" description="請調整關鍵字或篩選條件。SmartMatch 不會產生不存在的基金資料。" />
          ) : (
            <>
              <div className="hidden overflow-x-auto md:block">
                <table className="w-full min-w-[1180px] text-left">
                  <thead className="bg-white/[0.045] text-[11px] uppercase tracking-wide text-slate-500">
                    <tr><th className="px-5 py-3">基金</th><th className="px-4 py-3">基金公司</th><th className="px-4 py-3">類別</th><th className="px-4 py-3">幣別</th><th className="px-4 py-3 text-right">最新 NAV</th><th className="px-4 py-3">NAV 日期</th><th className="px-4 py-3 text-right">1Y NAV 報酬</th><th className="px-4 py-3">風險</th><th className="px-4 py-3">資料狀態</th><th className="px-4 py-3">來源</th></tr>
                  </thead>
                  <tbody>
                    {rows.map((fund) => <FundRow key={fund.identity.id} fund={fund} />)}
                  </tbody>
                </table>
              </div>
              <div className="divide-y divide-white/[0.07] md:hidden">
                {rows.map((fund) => <FundCard key={fund.identity.id} fund={fund} />)}
              </div>
            </>
          )}
        </section>

        {pagination && pagination.total > 0 && (
          <nav className="mt-5 flex items-center justify-between" aria-label="基金分頁">
            <Link aria-disabled={pagination.page <= 1} href={pagination.page > 1 ? asHref(current, { page: pagination.page - 1 }) : asHref(current, { page: 1 })} className={`rounded-lg border px-4 py-2 text-sm ${pagination.page <= 1 ? "pointer-events-none border-white/[0.06] text-slate-700" : "border-white/15 text-slate-300 hover:bg-white/[0.05]"}`}>← 上一頁</Link>
            <span className="text-xs text-slate-500">每頁 {pagination.pageSize} 筆</span>
            <Link aria-disabled={!pagination.hasNextPage} href={pagination.hasNextPage ? asHref(current, { page: pagination.page + 1 }) : asHref(current, { page: pagination.page })} className={`rounded-lg border px-4 py-2 text-sm ${!pagination.hasNextPage ? "pointer-events-none border-white/[0.06] text-slate-700" : "border-white/15 text-slate-300 hover:bg-white/[0.05]"}`}>下一頁 →</Link>
          </nav>
        )}

        <div className="mt-8 grid gap-3 text-xs text-slate-500 sm:grid-cols-3">
          <Info label="資料新鮮度" value={result?.meta.freshnessStatus ?? "UNKNOWN"} />
          <Info label="資料來源" value={display(result?.meta.source, "依各基金來源顯示")} />
          <Info label="涵蓋狀態" value="基金主檔已接線；級別資料為部分涵蓋" />
        </div>
      </div>
    </main>
  );
}

function FilterSelect({ name, label, value, options }: { name: string; label: string; value?: string; options: string[] }) {
  return <label><span className="mb-1.5 block text-[11px] font-semibold text-slate-500">{label}</span><select name={name} defaultValue={value ?? ""} className="w-full rounded-lg border border-white/15 bg-[#071020] px-3 py-2.5 text-sm outline-none focus:border-[#F5B700]"><option value="">全部</option>{options.map((option) => <option key={option} value={option}>{option}</option>)}</select></label>;
}

function SortLink({ current, active, field, direction, children }: { current: URLSearchParams; active: boolean; field: FundListQuery["sort"]; direction: "asc" | "desc"; children: React.ReactNode }) {
  return <Link href={asHref(current, { sort: field ?? "name", direction, page: 1 })} className={`rounded-full border px-3 py-1.5 transition-colors ${active ? "border-[#F5B700]/60 bg-[#F5B700]/10 text-[#F5B700]" : "border-white/10 text-slate-400 hover:border-white/25"}`}>{children}{active ? (direction === "asc" ? " ↓" : " ↑") : ""}</Link>;
}

type Fund = NonNullable<Awaited<ReturnType<typeof getFundList>>["data"]>[number];

// 2026-10-21（使用者核准）: 只有「核准銷售、官方來源從未申報過淨值」的基金用這個專屬文字——用
// fund.navPending 這個專屬旗標（見 fundService.ts），不是用 priceOrNav===null 推斷，因為後者也
// 包含「以前有報過、現在只是舊資料」這種不同的情況，不該混在一起顯示同一段文字。
const NAV_PENDING_SHORT = "尚未申報";
const NAV_PENDING_FULL = "官方尚未申報淨值";
const NAV_PENDING_DETAIL = "核准銷售中，尚未開始每日申報";
// 2026-11-07（使用者核准定案，「淨值未公開」）: navPending（從未申報過，上面）的超集——曾經申報過
// 但官方來源現在「-」或缺漏、且fund_history近30天沒有新淨值的級別（常見於I類型等法人級別）用
// 這個文字，不跟navPending共用同一段話，因為這種情況「有」最後一次的淨值日期可以附註，跟從未
// 申報過不同。判斷旗標見fund.navDisclosed（fundService.ts/navDisclosure.ts），絕不顯示舊數字或0。
const NAV_NOT_DISCLOSED_SHORT = "淨值未公開";
const NAV_NOT_DISCLOSED_FULL = "淨值未公開";
const NAV_NOT_DISCLOSED_DETAIL = "官方來源目前未公開此級別淨值（常見於法人／機構級別）";
// 2026-12-11（第十一輪，審核方裁示）: 「淨值未公開」原本混用在兩種不同情況——(1)這個級別
// 從來沒有被官方公開過淨值（例如法人I類型），跟(2)曾經有公開淨值、現在只是停更超過30天——
// 這兩種對使用者的意義完全不同，不該共用同一段文字。fund.metrics.asOfDate在navDisclosed===false
// 時仍然是上面fundMetrics()無條件填的row.latestNavDate，不是null就代表「曾經有過」。
function navNotDisclosedShort(fund: Fund): string {
  return fund.metrics.asOfDate ? "淨值已停止更新" : NAV_NOT_DISCLOSED_SHORT;
}
function navNotDisclosedFull(fund: Fund): string {
  return fund.metrics.asOfDate ? `淨值已停止更新（最後淨值日期：${dateLabel(fund.metrics.asOfDate)}）` : NAV_NOT_DISCLOSED_FULL;
}
function navNotDisclosedDetail(fund: Fund): string {
  return fund.metrics.asOfDate ? `最後一次公開淨值日期為 ${dateLabel(fund.metrics.asOfDate)}，此後官方來源未再公開這個級別的淨值` : NAV_NOT_DISCLOSED_DETAIL;
}

function navCellLabel(fund: Fund): React.ReactNode {
  if (fund.navPending) return <span title={`${NAV_PENDING_FULL}：${NAV_PENDING_DETAIL}`} className="cursor-help text-slate-400">{NAV_PENDING_SHORT}</span>;
  if (!fund.navDisclosed) return <span title={`${navNotDisclosedFull(fund)}：${navNotDisclosedDetail(fund)}`} className="cursor-help text-slate-400">{navNotDisclosedShort(fund)}</span>;
  return numberLabel(fund.metrics.priceOrNav, 4);
}

function FundRow({ fund }: { fund: Fund }) {
  return <tr className="border-t border-white/[0.055] text-[12px] transition-colors hover:bg-[#F5B700]/[0.035]"><td className="px-5 py-4"><Link href={`/funds/${encodeURIComponent(fund.identity.id)}`} className="max-w-[300px] font-semibold text-slate-100 hover:text-[#F5B700] hover:underline block">{fund.identity.name}{fund.shareClassCount > 1 ? <span title={`這個基金共有 ${fund.shareClassCount} 個級別，列表只顯示代表級別`} className="ml-2 cursor-help rounded bg-white/10 px-1.5 py-0.5 text-[10px] font-normal text-slate-400">共 {fund.shareClassCount} 個級別</span> : null}</Link><div className="mt-1 font-mono text-[10px] text-slate-600">{fund.identity.symbol}{fund.isin ? ` · ISIN ${fund.isin}` : ""}</div></td><td className="px-4 py-4 text-slate-300">{display(fund.company)}</td><td className="px-4 py-4 text-slate-400">{display(fund.category, "未分類")}</td><td className="px-4 py-4 text-slate-300">{formatCurrencyZh(fund.identity.currency)}</td><td className="px-4 py-4 text-right font-semibold text-white">{navCellLabel(fund)}</td><td className="px-4 py-4 text-slate-400">{fund.navPending ? "—" : !fund.navDisclosed ? (fund.metrics.asOfDate ? `最後：${dateLabel(fund.metrics.asOfDate)}` : "—") : dateLabel(fund.metrics.asOfDate)}</td><td className={`px-4 py-4 text-right font-semibold ${!fund.navDisclosed ? "text-slate-500" : fund.metrics.performance1Y === null ? "text-slate-600" : fund.metrics.performance1Y >= 0 ? "text-emerald-400" : "text-red-400"}`}>{!fund.navDisclosed ? navNotDisclosedShort(fund) : percentLabel(fund.metrics.performance1Y)}</td><td className="px-4 py-4 text-slate-400">{fund.riskLevel === null ? "未提供" : `等級 ${fund.riskLevel}`}</td><td className="px-4 py-4"><Status value={fund.freshnessStatus} /></td><td className="max-w-[180px] truncate px-4 py-4 text-slate-500" title={fund.source ?? undefined}>{display(fund.source, "未標示")}</td></tr>;
}

function FundCard({ fund }: { fund: Fund }) {
  return <article className="p-5"><Link href={`/funds/${encodeURIComponent(fund.identity.id)}`} className="block"><div className="flex items-start justify-between gap-3"><div><h2 className="font-bold text-white hover:text-[#F5B700] hover:underline">{fund.identity.name}{fund.shareClassCount > 1 ? <span title={`這個基金共有 ${fund.shareClassCount} 個級別，列表只顯示代表級別`} className="ml-2 cursor-help rounded bg-white/10 px-1.5 py-0.5 text-[10px] font-normal text-slate-400">共 {fund.shareClassCount} 個級別</span> : null}</h2><p className="mt-1 font-mono text-[10px] text-slate-600">{fund.identity.symbol}{fund.isin ? ` · ${fund.isin}` : ""}</p></div><Status value={fund.freshnessStatus} /></div></Link><div className="mt-4 grid grid-cols-2 gap-3 text-xs"><Info label="基金公司" value={display(fund.company)} /><Info label="類別 / 幣別" value={`${display(fund.category, "未分類")} · ${formatCurrencyZh(fund.identity.currency)}`} /><Info label="最新 NAV" value={fund.navPending ? NAV_PENDING_FULL : !fund.navDisclosed ? navNotDisclosedShort(fund) : numberLabel(fund.metrics.priceOrNav, 4)} /><Info label="NAV 日期" value={fund.navPending ? NAV_PENDING_DETAIL : !fund.navDisclosed ? (fund.metrics.asOfDate ? `最後公開：${dateLabel(fund.metrics.asOfDate)}` : NAV_NOT_DISCLOSED_DETAIL) : dateLabel(fund.metrics.asOfDate)} /><Info label="1Y NAV 報酬" value={!fund.navDisclosed ? navNotDisclosedShort(fund) : percentLabel(fund.metrics.performance1Y)} /><Info label="風險" value={fund.riskLevel === null ? "未提供" : `等級 ${fund.riskLevel}`} /></div><p className="mt-4 truncate border-t border-white/[0.06] pt-3 text-[10px] text-slate-600">來源：{display(fund.source, "未標示")}</p></article>;
}

const FRESHNESS_STATUS_LABEL_ZH: Record<string, string> = {
  CURRENT: "資料最新",
  HEALTHY_WAITING: "資料最新（等待下次更新）",
  PARTIAL_CURRENT: "部分資料最新",
  SOURCE_RECOVERY_PENDING: "來源待恢復",
  LICENSE_PENDING: "授權審核中",
  STALE: "資料過期",
  SUSPENDED: "已暫停",
  UNKNOWN: "狀態未知",
};

function Status({ value }: { value: string }) {
  const healthy = value === "CURRENT" || value === "HEALTHY_WAITING";
  return <span className={`inline-flex rounded-full border px-2 py-1 text-[9px] font-bold tracking-wide ${healthy ? "border-emerald-500/25 bg-emerald-500/10 text-emerald-400" : "border-white/10 bg-white/[0.04] text-slate-500"}`}>{FRESHNESS_STATUS_LABEL_ZH[value] ?? value}</span>;
}

function Info({ label, value }: { label: string; value: string }) {
  return <div><div className="mb-1 text-[10px] uppercase tracking-wide text-slate-600">{label}</div><div className="text-slate-300">{value}</div></div>;
}

function EmptyState({ title, description }: { title: string; description: string }) {
  return <div className="px-6 py-20 text-center"><div className="text-lg font-bold text-white">{title}</div><p className="mx-auto mt-2 max-w-lg text-sm leading-6 text-slate-500">{description}</p></div>;
}

