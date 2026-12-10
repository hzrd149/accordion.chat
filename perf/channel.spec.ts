import { test } from "@playwright/test";
import {
  CHANNEL, COMMUNITY, Recorder, RUNS, instrument, paginate, record, reloadChannel, signInAndOpen, testNsec, timeFirstRow,
} from "./harness";

// Real app, real relays, a fresh browser profile per run (Playwright contexts
// start with empty storage). Results append to test-results/perf/results.ndjson;
// summarize with `node perf/summarize.mjs`.

const nsec = testNsec();
const blocked = process.env.PERF_BLOCK_RELAY;

test.describe.configure({ mode: "serial" });
test.skip(!nsec, "No test identity: set PERF_SIGNER_FILE to a Concord CLI signer.json");

for (let run = 1; run <= RUNS; run++) {
  test(`#spam run ${run}${blocked ? ` (${blocked} black-holed)` : ""}`, async ({ browser }) => {
    const context = await browser.newContext();
    if (blocked) {
      // Accept the socket but never answer: a hung relay, not a refused one.
      await context.routeWebSocket((url) => url.href.startsWith(blocked), () => {});
    }
    await instrument(context);
    const page = await context.newPage();
    const recorder = new Recorder(page);
    const label = `run${run}${blocked ? "-blocked" : ""}`;
    try {
      // Cold: empty profile; the clock starts at sign-in, then the channel opens in-app.
      const signedIn = await signInAndOpen(page, nsec!);
      const cold = await timeFirstRow(page, recorder, `${label}-cold`, signedIn);
      const history = cold.ms === undefined ? undefined : await paginate(page, recorder, `${label}-cold`);

      // Warm: same profile, populated IndexedDB, a fresh page load onto the channel.
      const warmPage = await context.newPage();
      await page.close();
      const warmRecorder = new Recorder(warmPage);
      const loaded = await reloadChannel(warmPage);
      const warm = await timeFirstRow(warmPage, warmRecorder, `${label}-warm`, loaded);

      record({
        run, community: COMMUNITY, channel: CHANNEL, blocked, sdk: process.env.PERF_SDK_LABEL,
        coldFirstRowMs: cold.ms, coldHang: cold.hang, cold,
        warmFirstRowMs: warm.ms, warmHang: warm.hang, warm,
        history,
        relays: recorder.relaySummary().map(({ url, authChallenges, authSent, received }) => ({ url, authChallenges, authSent, events: received.EVENT ?? 0 })),
      });
    } finally {
      await context.close();
    }
  });
}
