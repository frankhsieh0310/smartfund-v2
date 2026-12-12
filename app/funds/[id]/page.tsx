import Link from "next/link";
import { notFound } from "next/navigation";
import { getFundDetail, type FundDetailData, type FundDetailRange, type FundSectionCoverage } from "../../../lib/data-platform/web/fundService.ts";
import { WebDataError } from "../../../lib/data-platform/web/errors.ts";
import { formatCurrencyZh } from "../../../lib/web/financial-format.ts";

export const dynamic = "force-dynamic";

const ranges: FundDetailRange[] = ["1M", "3M", "6M", "1Y", "3Y", "5Y", "MAX"];
const date = (value: string | null) => value ? new Intl.DateTimeFormat("zh-TW", { dateStyle: "medium" }).format(new Date(value)) : "—";
const number = (value: number | null, digits = 2) => value === null ? "—" : new Intl.NumberFormat("zh-TW", { maximumFractionDigits: digits }).format(value);
const percent = (value: number | null) => value === null ? "—" : `${value >= 0 ? "+" : ""}${number(value, 2)}%`;
const text = (value: string | null | undefined) => value?.trim() || "未提供";
// 2026-10-31（VERIFIED，自己造成的bug修正）: fund_fee_disclosure_monthly/fund_aum_disclosure_monthly
// 的 year_month 實際存的是 "YYYY-MM"（含dash，寫入端monthlyDisclosureFetch.ts/
// fundclearAumGapFill.ts都是這個格式），這裡原本錯寫成只接受"YYYYMM"（6位數字、不含dash）的
// 正則，導致正式網站上所有基金的「資料月份」跟每一筆費用標示都顯示「—」而不是「2026 年 09 月」
// ——VERIFIED 00968493A 正式網站截圖重現。
const yearMonthZh = (ym: string | null) => ym && /^\d{4}-\d{2}$/.test(ym) ? `${ym.slice(0, 4)} 年 ${ym.slice(5, 7)} 月` : "—";
// 2026-10-31（使用者核准，淨值過期標示）: 單純UI顯示用的門檻，跟freshness.ts裡健康報告用的
// PUBLICATION_AWARE(45天)分類無關、不共用——那個是給SYSTEM異常分類用的，這裡只是讓使用者
// 一眼看出「這不是今天的淨值」，門檻訂得更嚴格(7天)，不改動既有的異常分類邏輯。
const NAV_DELAY_WARNING_DAYS = 7;
function navDelayDays(isoDate: string | null): number | null {
  if (!isoDate) return null;
  const diffMs = Date.now() - new Date(isoDate).getTime();
  return Math.floor(diffMs / 86_400_000);
}

export default async function FundDetailPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ range?: string }> }) {
  const [{ id }, query] = await Promise.all([params, searchParams]);
  const range = ranges.includes((query.range ?? "1Y").toUpperCase() as FundDetailRange) ? (query.range ?? "1Y").toUpperCase() as FundDetailRange : "1Y";
  let response;
  try { response = await getFundDetail(id, 20, range); }
  catch (error) {
    if (error instanceof WebDataError && error.code === "NOT_FOUND") notFound();
    return <ErrorState />;
  }
  const fund = response.data;
  if (!fund) return <ErrorState />;
  const history = fund.history.data;
  return <main className="min-h-screen overflow-x-hidden bg-[#040a18] pb-20 text-slate-200 [&_section]:min-w-0">
    <Header />
    <div className="mx-auto max-w-[1500px] px-4 pt-28 sm:px-8">
      <Link href="/funds" className="text-xs font-semibold text-slate-500 hover:text-white">← 返回基金列表</Link>
      <section className="mt-5 border-b border-white/[0.08] pb-8">
        <div className="flex flex-wrap items-start justify-between gap-6"><div className="max-w-4xl"><p className="font-mono text-xs text-[#F5B700]">{text(fund.identity.code)}{fund.identity.isin ? ` · ISIN ${fund.identity.isin}` : ""}</p><h1 className="mt-3 text-3xl font-black tracking-tight text-white sm:text-5xl">{fund.identity.name}</h1><p className="mt-4 text-sm text-slate-400">{text(fund.company)} · {text(fund.assetClass)} · {text(fund.category)}</p></div><div className="flex shrink-0 items-start gap-3">{fund.identity.code ? <Link href={`/compare?type=FUND&code=${encodeURIComponent(fund.identity.code)}`} className="rounded-lg border border-[#F5B700]/50 px-4 py-2 text-xs font-bold text-[#F5B700] hover:bg-[#F5B700]/10">+ 加入比較</Link> : null}<Coverage value={response.meta.coverageStatus} /></div></div>
      </section>
      <section className="mt-6 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {/* 2026-12-11（第十一輪，審核方裁示）: 「淨值未公開」只留給從未公開過淨值的級別；曾經有
            過公開淨值、現在只是停更（fund.nav.data.date不是null）要改顯示「淨值已停止更新」，
            避免使用者以為這是從未上市申報的級別。 */}
        <Summary label="最新 NAV" value={fund.nav.coverage === "NAV_NOT_DISCLOSED" ? (fund.nav.data.date ? "淨值已停止更新" : "淨值未公開") : fund.nav.coverage === "SOURCE_PENDING" ? "官方尚未申報淨值" : `${number(fund.nav.data.value, 4)} ${formatCurrencyZh(fund.nav.data.currency)}`} note={fund.nav.coverage === "NAV_NOT_DISCLOSED" ? (fund.nav.data.date ? `最後淨值日期：${date(fund.nav.data.date)}` : "官方尚未公開過淨值") : fund.nav.coverage === "SOURCE_PENDING" ? "核准銷售中，尚未開始每日申報" : date(fund.nav.data.date)} warn={(() => { if (fund.nav.coverage === "NAV_NOT_DISCLOSED") return null; const d = navDelayDays(fund.nav.data.date); return d !== null && d > NAV_DELAY_WARNING_DAYS ? `資料延遲 ${d} 天` : null; })()} />
        <Summary label="1Y NAV 報酬" value={fund.performance.coverage === "NAV_NOT_DISCLOSED" ? (fund.nav.data.date ? "淨值已停止更新" : "淨值未公開") : percent(fund.performance.data.return1Y)} note="以 NAV 計算" />
        <Summary label="風險等級" value={fund.riskRating === null ? "—" : `等級 ${fund.riskRating}`} note="來源未提供時不推估" />
        <Summary label="資料狀態" value={FRESHNESS_STATUS_LABEL_ZH[response.meta.freshnessStatus] ?? response.meta.freshnessStatus} note={`更新 ${date(response.meta.lastUpdated)}`} />
      </section>
      <section className="mt-6 grid gap-6 xl:grid-cols-[1.6fr_1fr]">
        <Panel title="NAV 走勢" section={fund.history} footer><div className="mb-5 flex gap-2 overflow-x-auto pb-1">{ranges.map((item) => <Link key={item} href={`?range=${item}`} className={`shrink-0 rounded-full border px-3 py-1.5 text-xs ${range === item ? "border-[#F5B700]/70 bg-[#F5B700]/10 text-[#F5B700]" : "border-white/10 text-slate-500"}`}>{item}</Link>)}</div>{history.length > 1 ? <NavChart points={history} /> : <Empty title="尚無足夠 NAV 歷史資料" detail="不會以假數值繪製走勢。" />}</Panel>
        <Panel title="期間績效" section={fund.performance} footer><div className="grid grid-cols-2 gap-3">{[["1M", fund.performance.data.return1M], ["3M", fund.performance.data.return3M], ["6M", fund.performance.data.return6M], ["YTD", fund.performance.data.returnYtd], ["1Y", fund.performance.data.return1Y], ["3Y 年化", fund.performance.data.return3YAnnualized], ["5Y 年化", fund.performance.data.return5YAnnualized]].map(([label, value]) => <Metric key={label as string} label={`${label} NAV Return`} value={percent(value as number | null)} />)}</div></Panel>
      </section>
      <section className="mt-6 grid gap-6 xl:grid-cols-2">
        <Panel title="風險指標" section={fund.riskMetrics} footer>{fund.riskMetrics.data.length ? <div className="grid gap-3 sm:grid-cols-2">{fund.riskMetrics.data.map((item) => <Metric key={`${item.metricCode}-${item.period}`} label={`${item.metricCode} · ${item.period}`} value={number(item.value, 4)} detail={`${date(item.asOfDate)} · n=${item.observationCount} · ${item.calculationMethod}`} />)}</div> : <Empty title="尚無風險指標" />}</Panel>
        <Panel title="Share Classes" section={fund.shareClasses} footer>{fund.shareClasses.data.length ? <div className="space-y-3">{fund.shareClasses.data.map((item) => <div key={item.id} className="rounded-xl border border-white/[0.07] p-4"><div className="font-semibold text-white">{item.name}</div><div className="mt-2 text-xs leading-6 text-slate-500">{text(item.isin ?? item.code)} · {item.currency ? formatCurrencyZh(item.currency) : text(item.currency)} · {text(item.accumulationDistribution ?? item.distributionType)} · {item.hedged === null ? "避險未提供" : item.hedged ? `避險 ${text(item.hedgedCurrency)}` : "未避險"}</div></div>)}</div> : <Empty title="尚無 share class 資料" />}</Panel>
      </section>
      <Panel title="費用與條款" section={fund.feesTerms} footer className="mt-6">{fund.feesTerms.data.length ? <div className="overflow-x-auto"><table className="min-w-[950px] w-full text-left text-xs"><thead className="text-slate-500"><tr>{["Share Class", "管理費", "持續費用", "TER", "前收", "後收", "績效費", "最低投資", "配息頻率", "避險"].map((h) => <th key={h} className="px-3 py-3">{h}</th>)}</tr></thead><tbody>{fund.feesTerms.data.map((item) => <tr key={item.shareClass} className="border-t border-white/[0.06]"><td className="px-3 py-3 text-white">{item.shareClass}</td>{[item.managementFee, item.ongoingCharges, item.ter, item.salesChargeFront, item.salesChargeBack, item.performanceFee].map((value, index) => <td key={index} className="px-3 py-3">{percent(value)}</td>)}<td className="px-3 py-3">{number(item.minimumInitialInvestment)}</td><td className="px-3 py-3">{text(item.distributionFrequency)}</td><td className="px-3 py-3">{text(item.hedgingTerms)}</td></tr>)}</tbody></table></div> : <Empty title="尚無費用與條款" />}</Panel>
      <Panel title="境內基金規模與當月實際費用（SITCA 月申報）" section={fund.monthlyDisclosure} footer className="mt-6">
        {fund.monthlyDisclosure.data.yearMonth ? <>
          <p className="mb-4 text-xs text-slate-500">資料月份：{yearMonthZh(fund.monthlyDisclosure.data.yearMonth)} · 規模來源：{fund.monthlyDisclosure.data.aumSource === "FUNDCLEAR_QUERY_FUND_REPORT" ? "基金資訊觀測站 (FundClear)" : "證券投資信託暨顧問商業同業公會 (SITCA)"} · 費用來源：證券投資信託暨顧問商業同業公會 (SITCA)</p>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            <Metric label="基金規模" value={fund.monthlyDisclosure.data.aumTwd === null ? "—" : `${number(fund.monthlyDisclosure.data.aumTwd, 0)} 元`} />
            <Metric label="單位淨值" value={fund.monthlyDisclosure.data.navTwd === null ? "—" : number(fund.monthlyDisclosure.data.navTwd, 4)} />
            <Metric label="受益人數" value={fund.monthlyDisclosure.data.totalHolders === null ? "—" : number(fund.monthlyDisclosure.data.totalHolders, 0)} />
            <Metric label="本月申購總金額" value={fund.monthlyDisclosure.data.subscriptionTwd === null ? "—" : `${number(fund.monthlyDisclosure.data.subscriptionTwd, 0)} 元`} />
            <Metric label="本月買回總金額" value={fund.monthlyDisclosure.data.redemptionTwd === null ? "—" : `${number(fund.monthlyDisclosure.data.redemptionTwd, 0)} 元`} />
            <Metric
              label={`${yearMonthZh(fund.monthlyDisclosure.data.yearMonth)} 實際經理費（占淨資產）`}
              value={fund.monthlyDisclosure.data.mgmtFeePct === null ? "—" : `${number(fund.monthlyDisclosure.data.mgmtFeePct, 2)}%`}
              detail="當月實際比率，非公開說明書年費率"
            />
            <Metric
              label={`${yearMonthZh(fund.monthlyDisclosure.data.yearMonth)} 實際保管費（占淨資產）`}
              value={fund.monthlyDisclosure.data.custodianFeePct === null ? "—" : `${number(fund.monthlyDisclosure.data.custodianFeePct, 2)}%`}
              detail="當月實際比率，非公開說明書年費率"
            />
            <Metric
              label={`${yearMonthZh(fund.monthlyDisclosure.data.yearMonth)} 實際合計費用（占淨資產）`}
              value={fund.monthlyDisclosure.data.totalFeePct === null ? "—" : `${number(fund.monthlyDisclosure.data.totalFeePct, 2)}%`}
              detail="當月實際比率，非公開說明書年費率"
            />
          </div>
        </> : <Empty title="尚無 SITCA 月申報資料" />}
      </Panel>
      {fund.feeRateProspectus.data.mgmtFeeRateText || fund.feeRateProspectus.data.custodianFeeRateText ? <Panel title="公開說明書費率條文" section={fund.feeRateProspectus} footer className="mt-6">
        <p className="mb-4 text-xs text-slate-500">本公司公開說明書費率條文，係「年」費率規則原文（可能含多級距，非單一比率數字）；跟上方「SITCA 月申報」的當月實際費用占淨資產比率是不同指標，不可互相取代。{fund.feeRateProspectus.data.filedAt ? `公開說明書刊印日期：${date(fund.feeRateProspectus.data.filedAt)}` : null}</p>
        <div className="grid gap-4 sm:grid-cols-2">
          <div><div className="text-xs font-semibold text-slate-500">經理費率（年，公開說明書）</div><p className="mt-2 text-sm leading-6 text-slate-200">{text(fund.feeRateProspectus.data.mgmtFeeRateText)}</p></div>
          <div><div className="text-xs font-semibold text-slate-500">保管費率（年，公開說明書）</div><p className="mt-2 text-sm leading-6 text-slate-200">{text(fund.feeRateProspectus.data.custodianFeeRateText)}</p></div>
        </div>
        {fund.feeRateProspectus.data.sourceUrl ? <p className="mt-4 text-xs text-slate-500">來源：<a href={fund.feeRateProspectus.data.sourceUrl} target="_blank" rel="noreferrer" className="text-[#F5B700] hover:underline">公開資訊觀測站公開說明書 PDF</a></p> : null}
      </Panel> : null}
      {fund.annualMetricsFundclear.data.length ? <Panel title="境內基金年度報酬率與年度費用率（FundClear，僅適用單一級別基金）" section={fund.annualMetricsFundclear} footer className="mt-6">
        <div className="overflow-x-auto"><table className="min-w-[500px] w-full text-left text-xs"><thead className="text-slate-500"><tr>{["年度", "年度報酬率", "年度費用率（FundClear）", "報酬率來源"].map((h) => <th key={h} className="px-3 py-3">{h}</th>)}</tr></thead><tbody>{fund.annualMetricsFundclear.data.map((item) => <tr key={item.year} className="border-t border-white/[0.06]"><td className="px-3 py-3 text-white">{item.year} 年</td><td className="px-3 py-3">{percent(item.returnPct)}</td><td className="px-3 py-3">{item.feeRatePct === null ? "—" : `${number(item.feeRatePct, 2)}%`}</td><td className="px-3 py-3">{text(item.returnSource)}</td></tr>)}</tbody></table></div>
      </Panel> : null}
      {fund.offshoreScaleTdcc.data.scaleAmountMillions !== null ? <Panel title="基金全球規模（所有級別合計）" section={fund.offshoreScaleTdcc} footer className="mt-6">
        <p className="text-sm text-slate-300">{number(fund.offshoreScaleTdcc.data.scaleAmountMillions, 2)} 百萬 {fund.offshoreScaleTdcc.data.scaleCurrency}</p>
        <p className="mt-2 text-xs text-slate-500">資料日期：{date(fund.offshoreScaleTdcc.data.scaleAsOfDate)} · 來源：集保結算所 (TDCC)</p>
      </Panel> : null}
      {fund.offshoreTwHolding.data.twHoldingTwd !== null ? <Panel title="國人持有金額（新臺幣）" section={fund.offshoreTwHolding} footer className="mt-6">
        <p className="text-sm text-slate-300">{number(fund.offshoreTwHolding.data.twHoldingTwd, 0)} 元</p>
        <p className="mt-1 text-sm text-slate-300">國人持有比重：{fund.offshoreTwHolding.data.twHoldingPct === null ? "—" : `${number(fund.offshoreTwHolding.data.twHoldingPct, 2)}%`}</p>
        <p className="mt-2 text-xs text-slate-500">資料月份：{yearMonthZh(fund.offshoreTwHolding.data.yearMonth)} · 來源：基金資訊觀測站 (FundClear) · 這是台灣投資人持有金額，不是基金全球規模</p>
      </Panel> : null}
      <section className="mt-6 grid gap-6 xl:grid-cols-2">
        <Panel title="分類與 Benchmark" section={fund.classifications} footer>{fund.classifications.data.length ? <div className="space-y-3">{fund.classifications.data.map((item) => <div key={`${item.type}-${item.name}`} className="rounded-xl border border-white/[0.07] p-4"><div className="flex justify-between gap-4"><span className="text-slate-500">{item.type}</span><span className="text-right text-white">{item.value ?? item.name}</span></div>{item.benchmarkName && <p className="mt-2 text-xs text-slate-500">Benchmark：{item.benchmarkName}{item.benchmarkCode ? ` (${item.benchmarkCode})` : ""} · 僅識別資訊</p>}</div>)}</div> : <Empty title="尚無分類資料" />}</Panel>
        <Panel title="官方文件" section={fund.documents} footer>{fund.documents.data.length ? <div className="space-y-3">{fund.documents.data.map((item) => <a key={`${item.type}-${item.url}`} href={item.url} target="_blank" rel="noreferrer" className="block rounded-xl border border-white/[0.07] p-4 hover:border-white/20"><div className="font-semibold text-white">{item.title ?? item.type}</div><div className="mt-2 text-xs text-slate-500">{item.type} · {date(item.date)} · {text(item.language)}</div></a>)}</div> : <Empty title="尚無可驗證官方文件" />}</Panel>
      </section>
      <Panel title="最新持倉" section={fund.holdings} footer className="mt-6"><p className="mb-4 text-xs text-slate-500">報告日：{date(fund.holdings.data.reportDate)}{fund.holdings.data.staleWarning ? <span className="ml-2 text-amber-400">{fund.holdings.data.staleWarning}</span> : null}</p>{fund.holdings.data.items.length ? <div className="overflow-x-auto"><table className="min-w-[760px] w-full text-left text-xs"><thead className="text-slate-500"><tr><th className="px-3 py-3">持倉</th><th className="px-3 py-3">Security ID</th><th className="px-3 py-3 text-right">權重</th><th className="px-3 py-3 text-right">市值</th><th className="px-3 py-3">幣別</th></tr></thead><tbody>{fund.holdings.data.items.map((item, index) => <tr key={`${item.securityId}-${index}`} className="border-t border-white/[0.06]"><td className="px-3 py-3 text-white">{text(item.holdingName)}</td><td className="px-3 py-3 font-mono text-slate-500">{text(item.securityId)}</td><td className="px-3 py-3 text-right">{item.weightDisclosed ? percent(item.weight) : <span className="text-slate-500">來源未揭露比例</span>}</td><td className="px-3 py-3 text-right">{number(item.marketValue)}</td><td className="px-3 py-3">{item.currency ? formatCurrencyZh(item.currency) : text(item.currency)}</td></tr>)}</tbody></table></div> : <Empty title="尚無 holdings 資料" />}</Panel>
      <div className="mt-6 grid gap-6 lg:grid-cols-2">
        <Panel title="產業配置" section={fund.sectorAllocation} footer><p className="mb-4 text-xs text-slate-500">資料日期：{date(fund.sectorAllocation.asOfDate)} · 來源：Yahoo奇摩股市</p>{fund.sectorAllocation.data.length ? <div className="space-y-2">{fund.sectorAllocation.data.map((item) => <div key={item.label} className="flex items-center justify-between gap-3 text-xs"><span className="text-slate-300">{item.label}</span><span className="font-mono text-white">{percent(item.weight)}</span></div>)}</div> : <Empty title="尚無產業配置資料" />}</Panel>
        <Panel title="區域配置" section={fund.regionAllocation} footer><p className="mb-4 text-xs text-slate-500">資料日期：{date(fund.regionAllocation.asOfDate)} · 來源：Yahoo奇摩股市</p>{fund.regionAllocation.data.length ? <div className="space-y-2">{fund.regionAllocation.data.map((item) => <div key={item.label} className="flex items-center justify-between gap-3 text-xs"><span className="text-slate-300">{item.label}</span><span className="font-mono text-white">{percent(item.weight)}</span></div>)}</div> : <Empty title="尚無區域配置資料" />}</Panel>
        <Panel title="基金經理人" section={fund.managers} footer><p className="mb-4 text-xs text-slate-500">來源：Yahoo奇摩股市</p>{fund.managers.data.length ? <div className="space-y-2">{fund.managers.data.map((m) => <div key={m.name} className="flex items-center justify-between gap-3 text-xs"><span className="text-slate-300">{m.name}</span><span className="text-slate-500">到任：{date(m.startDate)}</span></div>)}</div> : <Empty title="尚無經理人資料" />}</Panel>
      </div>
      <Panel title="Fund Flows" section={fund.flows} footer className="mt-6"><Empty title="來源準備中" detail="SOURCE_PENDING；目前不以零值或推估值呈現。" /></Panel>
    </div>
  </main>;
}

function Header() { return <header className="fixed inset-x-0 top-0 z-50 border-b border-white/[0.08] bg-[#040a18]/90 backdrop-blur-xl"><div className="mx-auto flex h-20 max-w-[1700px] items-center justify-between px-4 sm:px-10"><Link href="/" className="text-[26px] font-black text-white">Smart<span className="text-[#F5B700]">Fund</span></Link><nav className="hidden gap-7 text-sm font-semibold text-slate-300 lg:flex"><Link href="/">市場總覽</Link><Link href="/etf">ETF</Link><Link href="/funds" className="text-[#F5B700]">基金</Link><Link href="/compare">比較</Link><Link href="/rankings">排行榜</Link></nav><Link href="/search" className="rounded-lg border border-white/20 px-4 py-2 text-sm">搜尋</Link></div></header>; }
function Panel<T>({ title, section, children, footer, className = "" }: { title: string; section: { coverage: FundSectionCoverage; provenance: { source: string | null; asOfDate: string | null; lastUpdated: string | null; provenanceStatus: string } }; children: React.ReactNode; footer?: boolean; className?: string }) { return <section className={`rounded-2xl border border-white/[0.08] bg-white/[0.025] p-5 sm:p-6 ${className}`}><div className="mb-5 flex items-center justify-between gap-3"><h2 className="text-lg font-bold text-white">{title}</h2><Coverage value={section.coverage} /></div>{children}{footer && <div className="mt-6 border-t border-white/[0.06] pt-4 text-[10px] leading-5 text-slate-600">Source: {text(section.provenance.source)} · As of: {date(section.provenance.asOfDate)} · Updated: {date(section.provenance.lastUpdated)} · Provenance: {section.provenance.provenanceStatus}</div>}</section>; }
const FRESHNESS_STATUS_LABEL_ZH: Record<string, string> = {
  CURRENT: "資料最新",
  HEALTHY_WAITING: "資料最新（等待下次更新）",
  PARTIAL_CURRENT: "部分資料最新",
  SOURCE_RECOVERY_PENDING: "來源待恢復",
  LICENSE_PENDING: "授權審核中",
  STALE: "資料過期",
  SUSPENDED: "已暫停",
  UNKNOWN: "狀態未知",
  AVAILABLE: "資料可用",
  FULL: "資料完整",
};

function Coverage({ value }: { value: string }) { const active = value === "AVAILABLE" || value === "CURRENT" || value === "PARTIAL_CURRENT"; return <span className={`shrink-0 rounded-full border px-2.5 py-1 text-[10px] font-bold tracking-wide ${active ? "border-emerald-500/25 bg-emerald-500/10 text-emerald-400" : "border-amber-500/25 bg-amber-500/10 text-amber-300"}`}>{FRESHNESS_STATUS_LABEL_ZH[value] ?? value}</span>; }
function Summary({ label, value, note, warn }: { label: string; value: string; note: string; warn?: string | null }) { return <div className="rounded-2xl border border-white/[0.08] bg-white/[0.025] p-5"><p className="text-xs text-slate-500">{label}</p><p className="mt-3 break-words text-xl font-bold text-white">{value}</p><p className="mt-2 text-[10px] text-slate-600">{note}</p>{warn ? <p className="mt-1.5 inline-block rounded-full border border-amber-500/40 bg-amber-500/10 px-2 py-0.5 text-[10px] font-semibold text-amber-400">⚠ {warn}</p> : null}</div>; }
function Metric({ label, value, detail }: { label: string; value: string; detail?: string }) { return <div className="rounded-xl border border-white/[0.07] p-4"><p className="text-xs text-slate-500">{label}</p><p className="mt-2 text-lg font-bold text-white">{value}</p>{detail && <p className="mt-2 text-[10px] leading-4 text-slate-600">{detail}</p>}</div>; }
function Empty({ title, detail }: { title: string; detail?: string }) { return <div className="flex min-h-32 items-center justify-center rounded-xl border border-dashed border-white/10 p-6 text-center"><div><p className="text-sm font-semibold text-slate-400">{title}</p>{detail && <p className="mt-2 text-xs text-slate-600">{detail}</p>}</div></div>; }
function ErrorState() { return <main className="flex min-h-screen items-center justify-center bg-[#040a18] px-6 text-center text-white"><div><h1 className="text-3xl font-black">基金資料暫時無法載入</h1><p className="mt-3 text-sm text-slate-400">請稍後再試，或返回基金列表。</p><Link href="/funds" className="mt-7 inline-flex rounded-lg border border-white/15 px-5 py-2.5 text-sm">返回基金列表</Link></div></main>; }
function NavChart({ points }: { points: FundDetailData["history"]["data"] }) { const values = points.flatMap((point) => point.nav === null ? [] : [point.nav]); if (values.length < 2) return <Empty title="尚無足夠 NAV 歷史資料" />; const min = Math.min(...values), max = Math.max(...values), span = max - min || 1; const coords = points.flatMap((point, index) => point.nav === null ? [] : [`${(index / Math.max(points.length - 1, 1)) * 100},${94 - ((point.nav - min) / span) * 82}`]).join(" "); return <div><svg viewBox="0 0 100 100" preserveAspectRatio="none" className="h-64 w-full" role="img" aria-label="基金 NAV 走勢"><defs><linearGradient id="nav-area" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="#F5B700" stopOpacity=".22"/><stop offset="1" stopColor="#F5B700" stopOpacity="0"/></linearGradient></defs><polygon points={`0,100 ${coords} 100,100`} fill="url(#nav-area)"/><polyline points={coords} fill="none" stroke="#F5B700" strokeWidth="1.5" vectorEffect="non-scaling-stroke"/></svg><div className="mt-2 flex justify-between text-[10px] text-slate-600"><span>{date(points[0]?.date ?? null)}</span><span>{date(points.at(-1)?.date ?? null)}</span></div></div>; }
