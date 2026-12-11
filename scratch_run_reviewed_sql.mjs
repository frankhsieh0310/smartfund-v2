import pg from "pg";
import fs from "node:fs";

const sql = fs.readFileSync("C:/Users/User/Desktop/tw-data-updater/review-output/2026-12-02_大佬雷達快取_重複基金_債券票面_REVIEWED.sql", "utf8");
console.log("file length:", sql.length);

const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
await c.connect();
try {
  const result = await c.query(sql);
  const final = Array.isArray(result) ? result[result.length - 1] : result;
  console.log("=== FINAL RESULT ROW ===");
  console.log(JSON.stringify(final.rows ?? final, null, 2));
} catch (e) {
  console.log("=== EXECUTION ERROR ===");
  console.log(e.message);
  console.log(JSON.stringify({ code: e.code, detail: e.detail, hint: e.hint, position: e.position }, null, 2));
} finally {
  await c.end();
}
