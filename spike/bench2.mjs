// SQLite-only diagnosis: worker exec time vs round trips, across pragma sets.
import { chromium } from "/home/robert/Projects/accordion/.claude/worktrees/agent-ac1067a9caa5998b0/node_modules/.pnpm/playwright@1.65.2/node_modules/playwright/index.mjs";
const base = process.argv[2];
const sets = process.argv[3] ? [process.argv[3]] : [
  "PRAGMA journal_mode = DELETE; PRAGMA synchronous = NORMAL; PRAGMA temp_store = MEMORY;",
  "PRAGMA journal_mode = TRUNCATE; PRAGMA synchronous = NORMAL; PRAGMA temp_store = MEMORY;",
  "PRAGMA journal_mode = PERSIST; PRAGMA synchronous = NORMAL; PRAGMA temp_store = MEMORY;",
  "PRAGMA journal_mode = TRUNCATE; PRAGMA synchronous = OFF; PRAGMA temp_store = MEMORY;",
  "PRAGMA journal_mode = MEMORY; PRAGMA synchronous = OFF; PRAGMA temp_store = MEMORY;",
];
const browser = await chromium.launch({ headless: true });
for (const pragmas of sets) {
  const context = await browser.newContext();
  const page = await context.newPage();
  page.on("pageerror", (e) => console.log("[pageerror]", e.message));
  await page.goto(`${base}?pragmas=${encodeURIComponent(pragmas)}`);
  await page.waitForFunction(() => document.getElementById("out")?.textContent === "ready");
  const rt = await page.evaluate(() => globalThis.roundTrips(2000));
  const result = await page.evaluate(() => globalThis.runBench("sqlite", 2000, 100, 10, 200));
  const info = await page.evaluate(() => globalThis.sqliteInfo());
  delete info.files;
  console.log(JSON.stringify({ rtUs: rt, ...result, ...info }));
  await context.close();
}
await browser.close();
