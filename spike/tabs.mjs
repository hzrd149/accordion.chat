// End-to-end: single-tab lock, hand-over, SQLite persistence and the IndexedDB override, against `pnpm dev` with
// VITE_TEST_DRIVER=1 and a local relay (`nak serve --port 10547`). External websockets are blocked.
// Usage: node spike/tabs.mjs <appUrl> <profileDir> [chromium|firefox|webkit]
import { chromium, firefox, webkit } from "@playwright/test";
import { randomBytes } from "node:crypto";

const [app, profile, engine = "chromium"] = process.argv.slice(2);
const browserType = { chromium, firefox, webkit }[engine];
const relay = "ws://localhost:10547";
let relayBlocked = false;
const log = (step, value = "") => console.log(`${step}${value === "" ? "" : ": " + JSON.stringify(value)}`);
const assert = (ok, message) => { if (!ok) throw new Error(`ASSERT: ${message}`); };

const context = await browserType.launchPersistentContext(profile, { headless: true });
await context.routeWebSocket(/.*/, (ws) => {
  const url = ws.url();
  if (url.startsWith("ws://localhost:5391")) return ws.connectToServer();
  if (url.startsWith(relay) && !relayBlocked) return ws.connectToServer();
  ws.close();
});
const watch = (page, label) => {
  page.on("pageerror", (error) => console.log(`[${label} pageerror]`, error.message));
  page.on("console", (message) => {
    if (message.type() === "error" || /SQLite|tab|IndexedDB/i.test(message.text())) console.log(`[${label} ${message.type()}]`, message.text().slice(0, 300));
  });
};
const driver = (page, timeout = 30_000) => page.waitForFunction(() => !!window.__accordionTest, null, { timeout });
const notice = (page) => page.getByText("Accordion is open in another tab").waitFor({ timeout: 30_000 });
const withTimeout = (page, fn, arg, ms = 30_000) => page.evaluate(([source, arg, ms]) => Promise.race([
  // eslint-disable-next-line no-new-func
  new Function("t", "arg", `return (${source})(t, arg)`)(window.__accordionTest, arg),
  new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), ms)),
]), [fn.toString(), arg, ms]);

const page1 = await context.newPage();
watch(page1, "tab1");
await page1.goto(app);
await driver(page1);
const key = randomBytes(32).toString("hex");
const pubkey = await page1.evaluate((key) => window.__accordionTest.signIn(key), key);
await page1.evaluate(() => window.__accordionTest.concordClient());
const backend = await page1.evaluate(() => window.__accordionTest.envelopeBackend());
log("1 tab1 backend", backend);
assert(backend.backend === "sqlite", "SQLite is the default backend");
const cid = await withTimeout(page1, (t, relays) => t.createCommunity("Tab test", relays), [relay], 90_000);
log("1 community", cid);
for (const text of ["one", "two", "three"]) await withTimeout(page1, (t, [cid, text]) => t.send(cid, text), [cid, text]);
log("1 messages", await withTimeout(page1, (t, cid) => t.messages(cid, 3), cid));
const info1 = await page1.evaluate(() => window.__accordionTest.sqliteInfo());
log("1 sqlite", info1);
assert(info1.files.some((name) => name === `/envelopes/${pubkey}/${cid}.sqlite3`), "community file exists");

// A second tab (on an invite link) must not boot.
const page2 = await context.newPage();
watch(page2, "tab2");
await page2.goto(`${app}invite/naddr1example`);
await notice(page2);
assert(!(await page2.evaluate(() => !!window.__accordionTest)), "tab 2 did not load the app");
log("2 tab2 blocked", true);

// Reloading the active tab keeps it active; the waiting tab stays blocked.
await page1.reload();
try { await driver(page1); }
catch (error) {
  const state = async (page) => page.evaluate(async () => ({
    text: document.body.innerText.slice(0, 60), tabId: sessionStorage.getItem("accordion:tab-id"),
    handoff: localStorage.getItem("accordion:active-tab:handoff"), locks: await navigator.locks.query(), driver: !!window.__accordionTest,
  }));
  console.log("tab1", JSON.stringify(await state(page1)));
  console.log("tab2", JSON.stringify(await state(page2)));
  throw error;
}
await page2.waitForTimeout(12_000);
assert(!(await page2.evaluate(() => !!window.__accordionTest)), "tab 2 still blocked after tab 1 reloaded");
log("2b tab1 kept the active role across reload", true);

// Use here: tab 1 shuts down and reloads into the notice; tab 2 boots on the preserved URL. No relay: SQLite only.
relayBlocked = true;
const started = Date.now();
await page2.getByRole("button", { name: "Use here" }).click();
await driver(page2);
log("3 hand-over ms", Date.now() - started);
await notice(page1);
assert(!(await page1.evaluate(() => !!window.__accordionTest)), "tab 1 is blocked after handing over");
assert(page2.url().endsWith("/invite/naddr1example"), "invite URL preserved");
await page2.evaluate(() => window.__accordionTest.concordClient());
log("3 tab2 backend", await page2.evaluate(() => window.__accordionTest.envelopeBackend()));
const offline = await withTimeout(page2, (t, cid) => t.messages(cid, 3), cid);
log("3 tab2 messages offline", offline);
assert(["one", "two", "three"].every((text) => offline.includes(text)), "history read from SQLite after hand-over");

// Closing the active tab lets the waiting tab take over by itself.
await page2.close();
await driver(page1);
log("4 tab1 took over after tab2 closed", true);
await page1.evaluate(() => window.__accordionTest.concordClient());

// Reload keeps the data (still offline).
await page1.reload();
await driver(page1);
await page1.evaluate(() => window.__accordionTest.concordClient());
log("5 after reload", await withTimeout(page1, (t, cid) => t.messages(cid, 3), cid));

// Forced IndexedDB: a fresh store refetches history from the relay (its sync checkpoints start empty).
await page1.evaluate(() => localStorage.setItem("accordion:envelope-backend", "indexeddb"));
relayBlocked = false;
await page1.reload();
await driver(page1);
await page1.evaluate(() => window.__accordionTest.concordClient());
log("6 override backend", await page1.evaluate(() => window.__accordionTest.envelopeBackend()));
log("6 indexeddb messages (refetched)", await withTimeout(page1, (t, cid) => t.messages(cid, 3), cid, 90_000));
const idbNames = async () => (await page1.evaluate(() => indexedDB.databases())).map((db) => db.name).filter((name) => name.startsWith("concord:envelopes:v1:"));
log("6 indexeddb envelope dbs", await idbNames());

// Back to SQLite: data is still there and the legacy IndexedDB copy is retired after restore.
await page1.evaluate(() => localStorage.removeItem("accordion:envelope-backend"));
relayBlocked = true;
await page1.reload();
await driver(page1);
await page1.evaluate(() => window.__accordionTest.concordClient());
log("7 backend", await page1.evaluate(() => window.__accordionTest.envelopeBackend()));
log("7 messages offline", await withTimeout(page1, (t, cid) => t.messages(cid, 3), cid));
await page1.waitForTimeout(6000);
const remaining = await idbNames();
log("7 indexeddb envelope dbs after SQLite restore", remaining);
assert(!remaining.some((name) => name.includes(pubkey)), "legacy IndexedDB envelopes deleted");

// Leaving deletes the community's file once the SDK finished erasing it.
relayBlocked = false;
const cid2 = await withTimeout(page1, (t, relays) => t.createCommunity("Second", relays), [relay], 90_000);
await withTimeout(page1, (t, [cid, text]) => t.send(cid, text), [cid2, "kept"]);
await withTimeout(page1, (t, cid) => t.leave(cid), cid, 60_000);
const files = async () => (await page1.evaluate(() => window.__accordionTest.sqliteInfo())).files;
let after = [];
for (let i = 0; i < 30; i++) {
  after = await files();
  if (!after.some((name) => name.includes(cid))) break;
  await page1.waitForTimeout(1000);
}
log("8 files after leaving the first community", after);
assert(!after.some((name) => name.includes(cid)), "left community's file deleted");
assert(after.some((name) => name.includes(cid2)), "other community's file kept");

// Sign-out erases every file of the account.
log("9 logout", await withTimeout(page1, (t, pubkey) => t.logout(pubkey), pubkey, 60_000));
const afterLogout = await files();
log("9 files after sign-out", afterLogout);
assert(!afterLogout.some((name) => name.includes(pubkey)), "account files erased");
log("OK");
await context.close();
