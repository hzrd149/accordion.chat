// Persistent-profile (real disk) benchmark: memory vs IndexedDB vs SQLite, with optional SQLite pragmas.
// Usage: node spike/bench3.mjs <url> <profileDir> <n> [pragmas] [kinds]
import { chromium } from "/home/robert/Projects/accordion/.claude/worktrees/agent-ac1067a9caa5998b0/node_modules/.pnpm/playwright@1.65.2/node_modules/playwright/index.mjs";
const [url, profile, n = "10000", pragmas, kinds = "memory,indexeddb,sqlite"] = process.argv.slice(2);
const context = await chromium.launchPersistentContext(profile, { headless: true });
const page = await context.newPage();
page.on("pageerror", (e) => console.log("[pageerror]", e.message));
await page.goto(pragmas ? `${url}?pragmas=${encodeURIComponent(pragmas)}` : url);
await page.waitForFunction(() => document.getElementById("out")?.textContent === "ready");
for (const kind of kinds.split(",")) {
  const result = await page.evaluate(([kind, n]) => globalThis.runBench(kind, n), [kind, Number(n)]);
  console.log(JSON.stringify(result));
}
if (kinds.includes("sqlite")) {
  const info = await page.evaluate(() => globalThis.sqliteInfo());
  console.log(JSON.stringify({ pragmas: info.pragmas, statements: info.statements, execMs: Math.round(info.execMs), commits: info.commits, commitMs: Math.round(info.commitMs) }));
}
await context.close();
