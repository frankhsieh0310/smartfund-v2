// Internal, read-only status page for the long-running Yahoo ETF/Fund cloud ingestion sweeps.
// No start/stop/reset/re-run/delete controls exist here on purpose — this page can only ever
// display what /api/yahoo-ingestion/progress (also read-only) returns.
//
// 2026-12 (visual audit fix): this page had zero access control — publicly reachable by anyone
// who knew the URL. Gated it the same way the rest of this codebase gates internal-only HTTP
// access (lib/cron/authorize.ts's Bearer-CRON_SECRET check, used by every app/api/cron/* route),
// just adapted for a browser-navigated page: a `?key=` query param compared against CRON_SECRET
// instead of an Authorization header (browsers can't set custom headers on a plain navigation).
// No CRON_SECRET configured, or no/mismatched key -> notFound() so this is indistinguishable from
// a route that doesn't exist, not a 401/403 that confirms the path is real.
import { notFound } from "next/navigation";
import YahooProgressClient from "./YahooProgressClient";

export const dynamic = "force-dynamic";

export default async function YahooProgressPage({ searchParams }: { searchParams: Promise<{ key?: string }> }) {
  const { key } = await searchParams;
  const secret = process.env.CRON_SECRET;
  if (!secret || key !== secret) notFound();
  return <YahooProgressClient />;
}
