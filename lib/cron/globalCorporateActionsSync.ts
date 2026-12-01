// 2026-12-01（功能與數據完整度總盤點 第10項）: corporate_actions（除權息/分割資料，影響技術
// 指標與報酬計算）原本的來源是scripts/data/corporate-actions/run-global-corporate-actions.ts——
// 一支設計成本機/Railway無限迴圈執行、用本機檔案系統（JSON checkpoint檔、log檔）記狀態的程式，
// 從來沒有寫production_scheduler_runs（查過是0筆），所以該服務掛掉後完全沒有任何監控訊號，
// 一路停到2026-08-18。這裡把同一套SEC EDGAR XBRL抓取與寫入邏輯（eventsFor/writeEvent，
// 逐字照抄那支原始程式的計算與SQL，只是格式化成可讀的TS，核心邏輯不變）搬到可被Vercel
// bounded呼叫、用資料庫記checkpoint的版本，不再依賴本機檔案。
import { createHash, randomUUID } from "node:crypto";
import { prisma } from "@/lib/prisma";

type Security = { id: string; ticker: string; name: string; exchange: string | null; country: string | null };
type SecIssuer = { cik_str: number; ticker: string; title: string };
type SecFact = { end?: string; val?: number; accn?: string; filed?: string; form?: string; fy?: number; fp?: string };
type Event = {
  security: Security; actionType: "CASH_DIVIDEND" | "STOCK_SPLIT" | "SHARE_BUYBACK";
  announcementDate: string | null; effectiveDate: string | null; amount: number | null; shareCount: number | null;
  currency: string | null; sourceEventId: string; sourceUrl: string; payload: Record<string, unknown>;
};

const SOURCE = "SEC_EDGAR_XBRL";

async function fetchJson(url: string): Promise<any> {
  const response = await fetch(url, {
    headers: { "user-agent": process.env.SEC_USER_AGENT ?? "SmartFund corporate-actions runner contact@smartfund.app", accept: "application/json" },
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`HTTP_${response.status}`);
  return response.json();
}

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([key]) => key !== "retrievedAt")
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, item]) => [key, stable(item)]),
    );
  }
  return value;
}
function checksum(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(stable(value))).digest("hex");
}

function facts(companyFacts: any, tag: string, units: string[]): { unit: string | null; rows: SecFact[] } {
  const all = companyFacts?.facts?.["us-gaap"]?.[tag]?.units ?? {};
  for (const unit of units) {
    if (Array.isArray(all[unit])) return { unit, rows: all[unit] as SecFact[] };
  }
  for (const [unit, rows] of Object.entries(all)) {
    if (Array.isArray(rows)) return { unit, rows: rows as SecFact[] };
  }
  return { unit: null, rows: [] };
}

function eventsFor(security: Security, issuer: SecIssuer, companyFacts: any): Event[] {
  const cik = String(issuer.cik_str).padStart(10, "0");
  const maxFactsPerType = 20;
  const specs = [
    { actionType: "CASH_DIVIDEND" as const, tag: "CommonStockDividendsPerShareDeclared", units: ["USD/shares", "USD / shares"], currency: "USD" },
    { actionType: "STOCK_SPLIT" as const, tag: "StockholdersEquityNoteStockSplitConversionRatio1", units: ["pure"], currency: null },
    { actionType: "SHARE_BUYBACK" as const, tag: "PaymentsForRepurchaseOfCommonStock", units: ["USD"], currency: "USD" },
  ];
  const result: Event[] = [];
  for (const spec of specs) {
    const selected = facts(companyFacts, spec.tag, spec.units);
    const seen = new Set<string>();
    const candidates = selected.rows
      .filter((x) => ["10-Q", "10-K", "8-K"].includes(x.form ?? "") && x.accn && x.filed && x.end && Number.isFinite(x.val))
      .sort((a, b) => (b.filed ?? "").localeCompare(a.filed ?? ""));
    for (const f of candidates) {
      const key = `${f.accn}:${spec.tag}:${f.end}`;
      if (seen.has(key)) continue;
      seen.add(key);
      result.push({
        security, actionType: spec.actionType, announcementDate: null, effectiveDate: null,
        amount: spec.actionType === "STOCK_SPLIT" ? null : f.val ?? null,
        shareCount: spec.actionType === "STOCK_SPLIT" ? f.val ?? null : null,
        currency: spec.currency, sourceEventId: key,
        sourceUrl: `https://www.sec.gov/Archives/edgar/data/${Number(cik)}/${f.accn!.replaceAll("-", "")}/`,
        payload: {
          sourceVersion: 3, tag: spec.tag, unit: selected.unit, form: f.form, accession: f.accn, fiscalYear: f.fy, fiscalPeriod: f.fp,
          value: f.val, otherSourceDate: f.filed, otherSourceDateMeaning: "SEC_FILING_DATE",
          sourceContextEnd: f.end, sourceContextEndMeaning: "XBRL_FACT_CONTEXT_END",
          announcementDate: null, announcementDateState: "SOURCE_DATE_NOT_ANNOUNCEMENT",
          exDate: null, recordDate: null, effectiveDate: null, effectiveDateState: "SOURCE_CONTEXT_DATE_NOT_EFFECTIVE",
          paymentDate: null, distributionType: spec.actionType === "CASH_DIVIDEND" ? "UNKNOWN" : null,
          ratioNumerator: spec.actionType === "STOCK_SPLIT" ? f.val : null, ratioDenominator: spec.actionType === "STOCK_SPLIT" ? 1 : null,
          verificationStatus: "PARTIAL_PROVENANCE",
          qualityStatus: spec.actionType === "STOCK_SPLIT" ? "SOURCE_LIMITED" : "REJECTED_SEMANTIC_CONFLICT",
          licenseStatus: "PUBLIC", retrievedAt: new Date().toISOString(),
        },
      });
      if (seen.size >= maxFactsPerType) break;
    }
  }
  return result;
}

async function writeEvent(event: Event): Promise<void> {
  const prior = await prisma.$queryRawUnsafe<Array<{ id: string; source_payload: any }>>(
    `SELECT id, source_payload FROM corporate_actions WHERE source = $1 AND source_event_id = $2 AND action_type = $3 LIMIT 1`,
    SOURCE, event.sourceEventId, event.actionType,
  );
  await prisma.$executeRawUnsafe(
    `INSERT INTO corporate_actions
       (id, security_id, action_type, announcement_date, effective_date, ex_date, record_date, payment_date, other_source_date,
        amount, share_count, currency, status, source, source_event_id, source_url, source_payload, ratio_numerator,
        ratio_denominator, distribution_type, verification_status, quality_status, raw_payload_checksum, parser_version,
        announcement_date_state, effective_date_state, date_semantics, semantic_state, provenance_state, freshness_state,
        lifecycle_state, retrieved_at, created_at, updated_at, first_seen_at, last_seen_at)
     VALUES ($1::uuid, $2, $3, $4::date, $5::date, NULL, NULL, NULL, ($12::jsonb->>'otherSourceDate')::date,
             $6, $7, $8, 'CONFIRMED', $9, $10, $11, $12::jsonb, $13,
             $14, $15, 'PARTIAL_PROVENANCE', $17, $16, 'sec-xbrl-v3',
             ($12::jsonb->>'announcementDateState'), ($12::jsonb->>'effectiveDateState'),
             jsonb_build_object('otherSourceDateMeaning','SEC_FILING_DATE','sourceContextEndMeaning','XBRL_FACT_CONTEXT_END',
               'exDateMissingReason','NOT_AVAILABLE_FROM_SEC_XBRL_FACT','recordDateMissingReason','NOT_AVAILABLE_FROM_SEC_XBRL_FACT',
               'paymentDateMissingReason','NOT_AVAILABLE_FROM_SEC_XBRL_FACT'),
             $18, 'PARTIAL_PROVENANCE', 'UNVERIFIED', 'UNVERIFIED', NOW(), NOW(), NOW(), NOW(), NOW())
     ON CONFLICT (source, source_event_id, action_type) DO UPDATE SET
       security_id = EXCLUDED.security_id, announcement_date = NULL, effective_date = NULL,
       other_source_date = EXCLUDED.other_source_date, amount = EXCLUDED.amount, share_count = EXCLUDED.share_count,
       currency = EXCLUDED.currency, source_url = EXCLUDED.source_url, source_payload = EXCLUDED.source_payload,
       ratio_numerator = EXCLUDED.ratio_numerator, ratio_denominator = EXCLUDED.ratio_denominator,
       distribution_type = EXCLUDED.distribution_type, verification_status = EXCLUDED.verification_status,
       quality_status = EXCLUDED.quality_status, raw_payload_checksum = EXCLUDED.raw_payload_checksum,
       parser_version = EXCLUDED.parser_version, announcement_date_state = EXCLUDED.announcement_date_state,
       effective_date_state = EXCLUDED.effective_date_state, date_semantics = EXCLUDED.date_semantics,
       semantic_state = EXCLUDED.semantic_state, provenance_state = EXCLUDED.provenance_state,
       freshness_state = EXCLUDED.freshness_state, lifecycle_state = EXCLUDED.lifecycle_state,
       retrieved_at = NOW(), last_seen_at = NOW(), updated_at = NOW()`,
    randomUUID(), event.security.id, event.actionType, event.announcementDate, event.effectiveDate,
    event.amount, event.shareCount, event.currency, SOURCE, event.sourceEventId, event.sourceUrl,
    JSON.stringify(event.payload), event.payload.ratioNumerator ?? null, event.payload.ratioDenominator ?? null,
    event.payload.distributionType ?? null, checksum(event.payload), event.payload.qualityStatus,
    event.actionType === "STOCK_SPLIT" ? "UNVERIFIED_LEGACY" : "REJECTED_SEMANTIC_CONFLICT",
  );
  void prior; // 修訂歷史（corporate_action_revisions）沿用原始程式邏輯裡需要verifiedPublishedRevision旗標才觸發，
  // 這條旗標在新流程裡目前還沒有上游來源會設成true，先不搬這段（避免搬一段永遠不會執行到的死碼），
  // 之後如果有真正的「官方已發布修訂」資料來源，再補上。
}

export type CorporateActionsOutcome = { securityId: string; ticker: string; status: "OK" | "NO_FACTS" | "ERROR"; eventsWritten: number; error?: string };

export async function runCorporateActionsBatch(candidates: Security[], byTicker: Map<string, SecIssuer>): Promise<{ outcomes: CorporateActionsOutcome[]; totalEventsWritten: number }> {
  const outcomes: CorporateActionsOutcome[] = [];
  let totalEventsWritten = 0;
  for (const security of candidates) {
    const issuer = byTicker.get(security.ticker.toUpperCase())!;
    try {
      const companyFacts = await fetchJson(`https://data.sec.gov/api/xbrl/companyfacts/CIK${String(issuer.cik_str).padStart(10, "0")}.json`);
      const events = eventsFor(security, issuer, companyFacts);
      for (const event of events) await writeEvent(event);
      totalEventsWritten += events.length;
      outcomes.push({ securityId: security.id, ticker: security.ticker, status: "OK", eventsWritten: events.length });
    } catch (error) {
      outcomes.push({ securityId: security.id, ticker: security.ticker, status: "ERROR", eventsWritten: 0, error: String(error).slice(0, 300) });
    }
    await new Promise((r) => setTimeout(r, 150)); // SEC rate-limit courtesy spacing，跟原始程式同一個理由
  }
  return { outcomes, totalEventsWritten };
}

export async function eligibleUsSecurities(): Promise<{ securities: Security[]; byTicker: Map<string, SecIssuer>; ready: Security[] }> {
  const securities = await prisma.$queryRawUnsafe<Security[]>(
    `SELECT id, ticker, name, exchange, country FROM securities WHERE ticker IS NOT NULL AND country IN ('United States','US','USA') ORDER BY ticker, id`,
  );
  const registry = await fetchJson("https://www.sec.gov/files/company_tickers.json");
  const issuers = Object.values(registry) as SecIssuer[];
  const byTicker = new Map(issuers.map((x) => [x.ticker.toUpperCase(), x]));
  return { securities, byTicker, ready: securities.filter((x) => byTicker.has(x.ticker.toUpperCase())) };
}
