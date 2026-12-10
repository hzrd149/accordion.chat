// Crash test: SIGKILL the whole browser while SQLite commits in a loop, then reopen and check integrity.
// Usage: node spike/crash.mjs <url> <profileDir> [rounds]
import { chromium } from "@playwright/test";
import { execFileSync } from "node:child_process";

const [url, profile, rounds = "5"] = process.argv.slice(2);
const kill = () => {
  const lines = execFileSync("ps", ["-eo", "pid,args"], { encoding: "utf8" }).split("\n");
  const pids = lines.filter((line) => line.includes(`--user-data-dir=${profile}`)).map((line) => Number(line.trim().split(/\s+/)[0]));
  for (const pid of pids) try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
  return pids.length;
};
for (let round = 1; round <= Number(rounds); round++) {
  const context = await chromium.launchPersistentContext(profile, { headless: true });
  const page = await context.newPage();
  await page.goto(url);
  await page.waitForFunction(() => document.getElementById("out")?.textContent === "ready");
  const before = await page.evaluate(() => globalThis.crashCheck());
  await page.evaluate(() => globalThis.crashWriter());
  await page.waitForTimeout(800 + Math.random() * 1500);
  const committed = await page.evaluate(() => globalThis.crashBatches);
  const killed = kill();
  console.log(JSON.stringify({ round, before, committedThisRound: committed, killedProcesses: killed }));
  await context.close().catch(() => {});
}
const context = await chromium.launchPersistentContext(profile, { headless: true });
const page = await context.newPage();
await page.goto(url);
await page.waitForFunction(() => document.getElementById("out")?.textContent === "ready");
console.log(JSON.stringify({ final: await page.evaluate(() => globalThis.crashCheck()) }));
await context.close();
