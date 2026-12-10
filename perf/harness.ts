// Shared instrumentation for the channel performance runs: login with a test
// identity, relay traffic accounting per WebSocket, console capture, and hang
// snapshots of what the page was waiting on.
import { readFileSync, mkdirSync, appendFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { BrowserContext, Page, WebSocket } from "@playwright/test";
import { nip19 } from "nostr-tools";

export const COMMUNITY = process.env.PERF_COMMUNITY ?? "e585dcb4fc7f6a0865da320fa3c1cc80f9fbe11cb59f7ab565dabf8259e15b02";
export const CHANNEL = process.env.PERF_CHANNEL ?? "0817d9b1def250c7dffdd76b687576087e481860a3f9939d9644100c2c23b275";
export const RUNS = Number(process.env.PERF_RUNS ?? 5);
/** A first message later than this counts as a hang and is captured. */
export const HANG_MS = Number(process.env.PERF_HANG_MS ?? 60_000);
/** Give up waiting for first rows after this long. */
export const FIRST_ROW_TIMEOUT_MS = Number(process.env.PERF_FIRST_ROW_TIMEOUT_MS ?? 180_000);
/** A page of history with no new rows for longer than this is a stall. */
export const STALL_MS = 2_000;
export const OUT = join(process.cwd(), "test-results", "perf");

/**
 * The test identity's secret key, read from a Concord CLI signer file
 * (PERF_SIGNER_FILE, default the Bellows agent's). Never logged or written out.
 */
export function testNsec(): string | undefined {
  const file = process.env.PERF_SIGNER_FILE ?? join(homedir(), ".local/share/concord-bellows/signer.json");
  try {
    const { key } = JSON.parse(readFileSync(file, "utf8")) as { key?: string };
    if (!key || !/^[0-9a-f]{64}$/i.test(key)) return undefined;
    return nip19.nsecEncode(Uint8Array.from(key.match(/../g)!.map((byte) => Number.parseInt(byte, 16))));
  } catch {
    return undefined;
  }
}

/**
 * Before any app script runs: turn on library debug logs, and count IndexedDB
 * work (requests on stores and indexes, and cursor steps) in window.__idb.
 */
export async function instrument(context: BrowserContext) {
  await context.addInitScript(() => {
    if (!localStorage.getItem("debug")) localStorage.setItem("debug", "applesauce:concord*");
    const counts: Record<string, number> = {};
    (window as unknown as { __idb: Record<string, number> }).__idb = counts;
    const wrap = (proto: object | undefined, name: string, label: string) => {
      const target = proto as Record<string, unknown> | undefined;
      const original = target?.[name];
      if (!target || typeof original !== "function") return;
      target[name] = function (this: unknown, ...args: unknown[]) {
        counts[label] = (counts[label] ?? 0) + 1;
        return (original as (...a: unknown[]) => unknown).apply(this, args);
      };
    };
    for (const name of ["get", "getAll", "getAllKeys", "getKey", "count", "openCursor", "openKeyCursor"]) {
      wrap(globalThis.IDBObjectStore?.prototype, name, `store.${name}`);
      wrap(globalThis.IDBIndex?.prototype, name, `index.${name}`);
    }
    for (const name of ["put", "add", "delete"]) wrap(globalThis.IDBObjectStore?.prototype, name, `write.${name}`);
    wrap(globalThis.IDBCursor?.prototype, "continue", "cursor.continue");
    wrap(globalThis.IDBDatabase?.prototype, "transaction", "transactions");
  });
}

/** IndexedDB work so far in this page (see instrument). */
export async function idbCounts(page: Page): Promise<Record<string, number>> {
  return page.evaluate(() => ({ ...(window as unknown as { __idb?: Record<string, number> }).__idb })).catch(() => ({}));
}

/** Total reads: store/index requests plus cursor steps (writes and transactions excluded). */
export function idbReads(counts: Record<string, number>) {
  return Object.entries(counts).filter(([key]) => /^(store|index|cursor)\./.test(key)).reduce((sum, [, n]) => sum + n, 0);
}

/** The app's test driver (src/services/test-driver.ts), present in VITE_TEST_DRIVER=1 builds. */
async function driverReady(page: Page) {
  await page.waitForFunction(() => Boolean((window as { __accordionTest?: unknown }).__accordionTest), undefined, { timeout: 30_000 });
}

export interface RelayStats {
  url: string;
  opened: number;
  closed: boolean;
  sent: Record<string, number>;
  received: Record<string, number>;
  /** Subscription ids sent a REQ with no EOSE/CLOSED yet. */
  openReqs: Map<string, number>;
  /** AUTH challenges received and AUTH responses sent / OK'd. */
  authChallenges: number;
  authSent: number;
  lastFrameAt: number;
}

export class Recorder {
  readonly start = Date.now();
  readonly relays = new Map<string, RelayStats>();
  readonly console: { t: number; type: string; text: string }[] = [];
  /** Periodic pager snapshots while waiting (see timeFirstRow). */
  readonly samples: { t: number; feed?: unknown }[] = [];

  constructor(page: Page) {
    page.on("console", (message) => {
      this.console.push({ t: Date.now() - this.start, type: message.type(), text: message.text().slice(0, 500) });
      if (this.console.length > 50_000) this.console.splice(0, 10_000);
    });
    page.on("websocket", (socket) => this.watch(socket));
  }

  private watch(socket: WebSocket) {
    const url = socket.url();
    const stats: RelayStats = this.relays.get(url) ?? {
      url, opened: 0, closed: false, sent: {}, received: {}, openReqs: new Map(), authChallenges: 0, authSent: 0, lastFrameAt: 0,
    };
    stats.opened++;
    stats.closed = false;
    this.relays.set(url, stats);
    const frame = (direction: "sent" | "received") => ({ payload }: { payload: string | Buffer }) => {
      stats.lastFrameAt = Date.now() - this.start;
      let message: unknown;
      try { message = JSON.parse(String(payload)); } catch { return; }
      if (!Array.isArray(message) || typeof message[0] !== "string") return;
      const [type, id] = message as [string, unknown];
      stats[direction][type] = (stats[direction][type] ?? 0) + 1;
      if (direction === "sent" && type === "REQ" && typeof id === "string") stats.openReqs.set(id, stats.lastFrameAt);
      if (direction === "sent" && type === "CLOSE" && typeof id === "string") stats.openReqs.delete(id);
      if (direction === "received" && (type === "EOSE" || type === "CLOSED") && typeof id === "string") stats.openReqs.delete(id);
      if (direction === "received" && type === "AUTH") stats.authChallenges++;
      if (direction === "sent" && type === "AUTH") stats.authSent++;
    };
    socket.on("framesent", frame("sent"));
    socket.on("framereceived", frame("received"));
    socket.on("close", () => { stats.closed = true; });
  }

  elapsed() {
    return Date.now() - this.start;
  }

  /** Per relay: traffic counts and what is still outstanding. */
  relaySummary() {
    const now = this.elapsed();
    return [...this.relays.values()].map((relay) => ({
      url: relay.url,
      opened: relay.opened,
      closed: relay.closed,
      sent: relay.sent,
      received: relay.received,
      authChallenges: relay.authChallenges,
      authSent: relay.authSent,
      silentForMs: now - relay.lastFrameAt,
      openReqs: [...relay.openReqs.values()].map((sentAt) => now - sentAt).sort((a, b) => b - a),
    }));
  }
}

/** The open channel's pager and SDK sync status (see src/helpers/feed-debug.ts). */
export async function feedSnapshot(page: Page, channel = CHANNEL): Promise<FeedSnapshot | undefined> {
  return page.evaluate((id) => (window as unknown as { __accordionTest?: { feed(id: string): unknown } }).__accordionTest?.feed(id) as FeedSnapshot | undefined, channel)
    .catch(() => undefined);
}

export interface FeedSnapshot {
  state: { rows: number; loading: boolean; localEnd: boolean; error?: string };
  wanted: number;
  pages: { state: string; rows: number; error?: string }[];
  sync?: unknown;
}

/** Record everything about a hang or stall for later reading. */
export async function captureHang(page: Page, recorder: Recorder, label: string) {
  mkdirSync(join(OUT, "hangs"), { recursive: true });
  const file = join(OUT, "hangs", `${label}-${Date.now()}.json`);
  const statusText = await page.locator('[role="status"]').allInnerTexts().catch(() => []);
  writeFileSync(file, JSON.stringify({
    label,
    atMs: recorder.elapsed(),
    url: page.url(),
    feed: await feedSnapshot(page),
    statusText,
    relays: recorder.relaySummary(),
    samples: recorder.samples,
    consoleLines: recorder.console.length,
  }, null, 2));
  writeFileSync(file.replace(/\.json$/, ".console.log"), recorder.console.map(({ t, type, text }) => `${t} ${type} ${text}`).join("\n"));
  return file;
}

export function record(result: Record<string, unknown>) {
  mkdirSync(OUT, { recursive: true });
  appendFileSync(join(OUT, "results.ndjson"), `${JSON.stringify({ at: new Date().toISOString(), ...result })}\n`);
}

const CHANNEL_PATH = `/c/${COMMUNITY}/${CHANNEL}`;
type Driver = { signIn(key: string): string; navigate(path: string): void; loadOlder(id: string): boolean };
const driver = (page: Page) => ({
  signIn: (key: string) => page.evaluate((k) => (window as unknown as { __accordionTest: Driver }).__accordionTest.signIn(k), key),
  navigate: (path: string) => page.evaluate((p) => (window as unknown as { __accordionTest: Driver }).__accordionTest.navigate(p), path),
  loadOlder: () => page.evaluate((id) => (window as unknown as { __accordionTest: Driver }).__accordionTest.loadOlder(id), CHANNEL),
});

/** Cold start: a fresh profile signs in through the driver, then opens the channel in-app. Returns the sign-in time. */
export async function signInAndOpen(page: Page, nsec: string) {
  await page.goto("/");
  await driverReady(page);
  const signedIn = Date.now();
  await driver(page).signIn(nsec);
  await driver(page).navigate(CHANNEL_PATH);
  return signedIn;
}

/** Warm start: a page load straight onto the channel (the account stays signed in). Returns the load start. */
export async function reloadChannel(page: Page) {
  const started = Date.now();
  await page.goto(CHANNEL_PATH);
  return started;
}

/** Time from `since` until the first message row renders; capture a hang if it is slow or never comes. */
export async function timeFirstRow(page: Page, recorder: Recorder, label: string, since: number) {
  const hangTimer = setTimeout(() => void captureHang(page, recorder, `${label}-slow-first-row`), Math.max(0, HANG_MS - (Date.now() - since)));
  const sampler = setInterval(() => {
    void feedSnapshot(page).then((feed) => recorder.samples.push({ t: recorder.elapsed(), feed }));
  }, 5_000);
  try {
    await page.locator("[data-msg-id]").first().waitFor({ timeout: FIRST_ROW_TIMEOUT_MS });
    return { ms: Date.now() - since, hang: undefined as string | undefined, ...await workSoFar(page) };
  } catch {
    return { ms: undefined, hang: await captureHang(page, recorder, `${label}-no-first-row`), ...await workSoFar(page) };
  } finally {
    clearTimeout(hangTimer);
    clearInterval(sampler);
  }
}

/** Database reads and pager emissions so far: what the page did to get here. */
async function workSoFar(page: Page) {
  const counts = await idbCounts(page);
  const feed = await feedSnapshot(page);
  const pages = (feed?.pages ?? []) as { provisionals?: number; settled?: number }[];
  return {
    idbReads: idbReads(counts),
    idbWrites: Object.entries(counts).filter(([key]) => key.startsWith("write.")).reduce((sum, [, n]) => sum + n, 0),
    idbTransactions: counts.transactions ?? 0,
    provisionals: pages.reduce((sum, p) => sum + (p.provisionals ?? 0), 0),
    settled: pages.reduce((sum, p) => sum + (p.settled ?? 0), 0),
  };
}

/** Scroll back to the start of local history, timing each page of the pager. */
export async function paginate(page: Page, recorder: Recorder, label: string, budgetMs = Number(process.env.PERF_HISTORY_BUDGET_MS ?? 15 * 60_000)) {
  const pages: { ms: number; rows: number }[] = [];
  const stalls: { atRows: number; ms: number; hang?: string }[] = [];
  const began = Date.now();
  let rows = (await feedSnapshot(page))?.state.rows ?? 0;
  while (Date.now() - began < budgetMs) {
    const pageStart = Date.now();
    let captured: string | undefined;
    let snapshot: FeedSnapshot | undefined;
    for (;;) {
      // Ask the pager directly (it ignores the call while a page is loading).
      await driver(page).loadOlder();
      await page.waitForTimeout(100);
      snapshot = await feedSnapshot(page);
      if (!snapshot || snapshot.state.rows > rows || snapshot.state.localEnd || snapshot.state.error) break;
      const waited = Date.now() - pageStart;
      if (waited > HANG_MS && !captured) captured = await captureHang(page, recorder, `${label}-page-${pages.length}`);
      if (waited > FIRST_ROW_TIMEOUT_MS) break;
    }
    const ms = Date.now() - pageStart;
    if (!snapshot || snapshot.state.error || snapshot.state.rows <= rows) {
      stalls.push({ atRows: rows, ms, hang: captured ?? await captureHang(page, recorder, `${label}-page-${pages.length}-stuck`) });
      break;
    }
    if (ms > STALL_MS) stalls.push({ atRows: rows, ms, hang: captured });
    pages.push({ ms, rows: snapshot.state.rows - rows });
    rows = snapshot.state.rows;
    if (snapshot.state.localEnd) break;
  }
  const final = await feedSnapshot(page);
  return { pages, stalls, totalRows: rows, reachedEnd: Boolean(final?.state.localEnd), ms: Date.now() - began, ...await workSoFar(page) };
}
