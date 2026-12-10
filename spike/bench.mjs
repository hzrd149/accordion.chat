// Drive sqlite-bench.html in Chromium: benchmark, then two-tab sahpool behaviour.
import { chromium } from "/home/robert/Projects/accordion/.claude/worktrees/agent-ac1067a9caa5998b0/node_modules/.pnpm/playwright@1.65.2/node_modules/playwright/index.mjs";

const url = process.argv[2];
const n = Number(process.argv[3] ?? 10000);
const browser = await chromium.launch({ headless: true });
const context = await browser.newContext();
const page = await context.newPage();
page.on("console", (m) => console.log("[console]", m.type(), m.text()));
page.on("pageerror", (e) => console.log("[pageerror]", e.message));
await page.goto(url);
await page.waitForFunction(() => document.getElementById("out")?.textContent === "ready");
console.log("crossOriginIsolated:", await page.evaluate(() => crossOriginIsolated));
for (const round of [1, 2]) {
  for (const kind of ["memory", "indexeddb", "sqlite"]) {
    const result = await page.evaluate(([kind, n]) => globalThis.runBench(kind, n), [kind, n]);
    console.log(`round${round}`, JSON.stringify(result));
  }
}
console.log("pool:", JSON.stringify(await page.evaluate(() => globalThis.sqliteInfo())));
// Second tab in the same profile/origin while the first holds the pool.
const second = await context.newPage();
second.on("console", (m) => console.log("[tab2 console]", m.type(), m.text()));
await second.goto(url);
await second.waitForFunction(() => document.getElementById("out")?.textContent === "ready");
const tab2 = await Promise.race([
  second.evaluate(() => globalThis.runBench("sqlite", 100, 10, 2, 5)),
  new Promise((resolve) => setTimeout(() => resolve("timeout after 20s"), 20000)),
]);
console.log("tab2 while tab1 open:", JSON.stringify(tab2));
await page.close();
await new Promise((resolve) => setTimeout(resolve, 1000));
const third = await context.newPage();
await third.goto(url);
await third.waitForFunction(() => document.getElementById("out")?.textContent === "ready");
const tab3 = await Promise.race([
  third.evaluate(() => globalThis.runBench("sqlite", 100, 10, 2, 5)),
  new Promise((resolve) => setTimeout(() => resolve("timeout after 20s"), 20000)),
]);
console.log("new tab after tab1 closed (tab2 still open):", JSON.stringify(tab3));
await browser.close();
