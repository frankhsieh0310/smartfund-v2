import { fetchYahooTwCashDividendYield } from "./lib/yahoo/twDividendYieldPage";

async function main() {
  const symbols = ["00912.TW", "00850.TW", "00982D.TW", "00904.TW", "00849B.TWO", "00885.TW"];
  for (const s of symbols) {
    try {
      const r = await fetchYahooTwCashDividendYield(s);
      console.log(s, "OK", JSON.stringify(r));
    } catch (e: any) {
      console.log(s, "ERROR:", e?.message ?? e, e?.httpStatus ?? "");
    }
    await new Promise((r) => setTimeout(r, 800));
  }
}
main().catch((e) => { console.error("FATAL", e); process.exit(1); });
