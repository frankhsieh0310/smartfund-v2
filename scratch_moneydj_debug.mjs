import { withPage } from "./lib/etf-holdings-engine/adapters/browserUtil.ts";

const text = await withPage(async (page) => {
  await page.goto("https://www.moneydj.com/funddj/ya/yp010000.djhtm?a=ACTR32", { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForFunction(() => document.body.innerText.includes("淨值日期"), { timeout: 20000 });
  return page.evaluate(() => document.body.innerText);
});
const idx2 = text.indexOf("淨值日期");
console.log(JSON.stringify(text.slice(idx2, idx2 + 200)));
process.exit(0);
