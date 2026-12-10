// Raw OPFS SAH write/flush cost and trivial SQLite transactions, in an incognito context and a persistent profile.
import { chromium } from "/home/robert/Projects/accordion/.claude/worktrees/agent-ac1067a9caa5998b0/node_modules/.pnpm/playwright@1.65.2/node_modules/playwright/index.mjs";
const url = process.argv[2];
const run = async (label, context) => {
  const page = await context.newPage();
  await page.goto(url);
  await page.waitForFunction(() => document.getElementById("out")?.textContent === "ready");
  console.log(label, JSON.stringify(await page.evaluate(() => globalThis.sqliteProbe())));
  await context.close();
};
const browser = await chromium.launch({ headless: true });
await run("incognito-context", await browser.newContext());
await browser.close();
await run("persistent-profile", await chromium.launchPersistentContext(process.argv[3], { headless: true }));
