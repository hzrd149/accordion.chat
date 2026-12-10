import { test } from "@playwright/test";
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { COMMUNITY, OUT, Recorder, feedSnapshot, instrument, testNsec } from "./harness";

// Repro: does an upvote in a forum (the post list, then an opened post) make the
// view reload? Publications stop at the WebSocket proxy, which answers each
// EVENT with a relay OK itself: the vote completes through the app and library,
// but nothing reaches a relay.

const FORUM = process.env.PERF_FORUM ?? "cde56e3c1b2eae64bec4cb60a157753dadf397ef5c37973ed0e8fde0010f780d";
const nsec = testNsec();
test.skip(!nsec, "No test identity: set PERF_SIGNER_FILE to a Concord CLI signer.json");

test("forum upvote keeps the post list", async ({ browser }) => {
  const context = await browser.newContext();
  const dropped: string[] = [];
  await context.routeWebSocket(/.*/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((message) => {
      if (typeof message === "string" && message.startsWith('["EVENT"')) {
        const [, event] = JSON.parse(message) as [string, { id: string }];
        dropped.push(event.id);
        ws.send(JSON.stringify(["OK", event.id, true, ""]));
        return;
      }
      server.send(message);
    });
  });
  await instrument(context);
  const page = await context.newPage();
  const recorder = new Recorder(page);
  try {
    await page.goto("/");
    await page.waitForFunction(() => Boolean((window as { __accordionTest?: unknown }).__accordionTest));
    await page.evaluate((key) => (window as unknown as { __accordionTest: { signIn(k: string): void } }).__accordionTest.signIn(key), nsec!);
    await page.evaluate((path) => (window as unknown as { __accordionTest: { navigate(p: string): void } }).__accordionTest.navigate(path), `/c/${COMMUNITY}/${FORUM}`);

    await page.locator('section[aria-label="Forum posts"] li').first().waitFor({ timeout: 180_000 });
    // Let catch-up quiet down: wait until the pager has settled and stayed settled for 5 s (max 3 min).
    const quietSince = { t: Date.now(), provisionals: -1 };
    for (const deadline = Date.now() + 180_000; Date.now() < deadline;) {
      const feed = await feedSnapshot(page, FORUM);
      const provisionals = feed?.pages.reduce((sum, p) => sum + ((p as { provisionals?: number }).provisionals ?? 0), 0) ?? -1;
      if (provisionals !== quietSince.provisionals || feed?.state.loading) Object.assign(quietSince, { t: Date.now(), provisionals });
      else if (Date.now() - quietSince.t > 5_000) break;
      await page.waitForTimeout(250);
    }

    type Probe = { root: string; items: string };
    const measure = async (label: string, probe: Probe, vote: () => Promise<void>) => {
      // Mark the view's root so a remount is visible, and log its item count on every DOM change.
      await page.evaluate(({ root, items }) => {
        const element = document.querySelector(root) as (HTMLElement & { __marker?: boolean }) | null;
        if (element) element.__marker = true;
        const log: { t: number; items: number; loading: boolean }[] = [];
        (window as unknown as { __viewLog: typeof log }).__viewLog = log;
        const start = performance.now();
        const sample = () => {
          const current = document.querySelector(root);
          log.push({
            t: Math.round(performance.now() - start),
            items: current?.querySelectorAll(items).length ?? -1,
            loading: Boolean(current?.textContent?.match(/Loading|unavailable/)),
          });
        };
        const observer = new MutationObserver(sample);
        observer.observe(document.body, { childList: true, subtree: true });
        (window as unknown as { __viewStop: () => void }).__viewStop = () => observer.disconnect();
        sample();
      }, probe);
      const before = await feedSnapshot(page, FORUM);
      const t0 = Date.now();
      await vote();
      const samples: { t: number; feed: unknown }[] = [];
      while (Date.now() - t0 < 15_000) {
        samples.push({ t: Date.now() - t0, feed: await feedSnapshot(page, FORUM) });
        await page.waitForTimeout(250);
      }
      const after = await page.evaluate(({ root }) => {
        (window as unknown as { __viewStop: () => void }).__viewStop();
        const element = document.querySelector(root) as (HTMLElement & { __marker?: boolean }) | null;
        return { sameRoot: Boolean(element?.__marker), log: (window as unknown as { __viewLog: { t: number; items: number; loading: boolean }[] }).__viewLog };
      }, probe);
      const itemsBefore = after.log[0]?.items;
      return {
        label,
        itemsBefore,
        minItems: Math.min(...after.log.map((entry) => entry.items)),
        blanked: after.log.filter((entry) => entry.items < (itemsBefore ?? 0) || entry.loading).slice(0, 8),
        sameRoot: after.sameRoot,
        before,
        samples: samples.filter((_, i) => i % 4 === 0),
      };
    };

    const results = [];
    results.push(await measure("post list", { root: 'section[aria-label="Forum posts"]', items: "li" },
      () => page.getByRole("button", { name: "Upvote" }).first().click()));

    // The opened post page: the root post and its replies.
    await page.locator('section[aria-label="Forum posts"] li button').first().click();
    await page.locator("h1").first().waitFor({ timeout: 60_000 });
    await page.waitForTimeout(3_000);
    results.push(await measure("opened post", { root: "main, #root", items: "h1, [data-msg-id], .flex.gap-3" },
      () => page.getByRole("button", { name: "Upvote" }).first().click()));

    mkdirSync(OUT, { recursive: true });
    writeFileSync(join(OUT, "forum-vote.json"), JSON.stringify({ results, publicationsAnsweredLocally: dropped.length }, null, 2));
    writeFileSync(join(OUT, "forum-vote.console.log"), recorder.console.map(({ t, type, text }) => `${t} ${type} ${text}`).join("\n"));
    for (const r of results) console.log(JSON.stringify({ label: r.label, itemsBefore: r.itemsBefore, minItems: r.minItems, blanked: r.blanked, sameRoot: r.sameRoot }));
    console.log("publications answered locally:", dropped.length);
  } finally {
    await context.close();
  }
});
