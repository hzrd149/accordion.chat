import { describe, expect, it, vi } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { BehaviorSubject, filter, map, NEVER, Observable, of, share, Subject } from "rxjs";
import type { NostrEvent } from "applesauce-core/helpers/event";
import type { SocialGraphLoader, SocialGraphStatus } from "applesauce-loaders/loaders";

vi.mock("../nostr", () => ({
  pool: {},
  eventStore: { replaceable: () => NEVER },
  accounts: { active$: NEVER },
  LOOKUP_RELAYS: [],
}));
vi.mock("./concord-media", () => ({ retireLegacyImageCache: async () => {} }));
vi.mock("./sqlite/maintenance", () => ({ eraseSqliteEnvelopes: async () => {} }));

const {
  createSocialGraphService, isInNetwork, needsRefresh, openSnapshotDatabase, readSnapshot, SOCIAL_GRAPH_MAX_AGE_MS,
} = await import("./social-graph");
const { retireAccountResources, finishAccountErasure } = await import("./account-lifecycle");
const { eraseAccountData } = await import("../helpers/account-erasure");
const { NETWORK_MAX_DISTANCE } = await import("../helpers/discover");

const pk = (n: number) => n.toString(16).padStart(64, "0");
const ROOT = pk(1), A = pk(2), B = pk(3), C = pk(4), M = pk(5), X = pk(6);
let created = 1000;
const event = (kind: number, author: string, ps: string[]): NostrEvent =>
  ({ id: pk(created), pubkey: author, created_at: created++, kind, tags: ps.map((p) => ["p", p]), content: "", sig: "" });

const status = (found: number, done: boolean, extra: Partial<SocialGraphStatus> = {}): SocialGraphStatus =>
  ({ requested: found, found, missing: 0, queued: 0, inFlight: done ? 0 : 1, done, relays: {}, ...extra });

interface LoaderOptions {
  onClose?: () => void;
  /** Overrides the final status, e.g. to report missing lists. */
  final?: Partial<SocialGraphStatus>;
  /** Milliseconds between batches when `events` is a list of batches. */
  gap?: number;
}

/**
 * A loader whose one shared run emits `events` (one batch, or several batches `gap` ms apart)
 * then completes, or never ends when `events` is undefined.
 */
function fakeLoader(events?: NostrEvent[] | NostrEvent[][], opts: LoaderOptions = {}) {
  const batches = events && (Array.isArray(events[0]) ? events as NostrEvent[][] : [events as NostrEvent[]]);
  return vi.fn<SocialGraphLoader>(() => {
    const run$ = new Observable<{ event?: NostrEvent; status?: SocialGraphStatus }>((sub) => {
      sub.next({ status: status(0, false) });
      const timers: ReturnType<typeof setTimeout>[] = [];
      if (batches) {
        let found = 0;
        batches.forEach((batch, i) => timers.push(setTimeout(() => {
          for (const e of batch) sub.next({ event: e });
          found += batch.length;
          if (i < batches.length - 1) return;
          sub.next({ status: status(found, true, opts.final) });
          sub.complete();
        }, i * (opts.gap ?? 0))));
      }
      return () => { timers.forEach(clearTimeout); opts.onClose?.(); };
    }).pipe(share());
    return {
      events$: run$.pipe(filter((m) => !!m.event), map((m) => m.event!)),
      status$: run$.pipe(filter((m) => !!m.status), map((m) => m.status!)),
    };
  });
}

interface ServiceOptions {
  loader: SocialGraphLoader;
  idb: IDBFactory;
  now?: number | (() => number);
  active$?: Observable<string | undefined>;
  mutes?: NostrEvent;
  muteList$?: Observable<NostrEvent | undefined>;
  muteTimeoutMs?: number;
}

function service(opts: ServiceOptions) {
  return createSocialGraphService({
    loader: opts.loader,
    indexedDB: () => opts.idb,
    outboxes: async () => ["wss://outbox.example"],
    muteList$: () => opts.muteList$ ?? of(opts.mutes),
    activePubkey$: opts.active$ ?? of(ROOT),
    now: typeof opts.now === "function" ? opts.now : () => (opts.now as number | undefined) ?? 1_000_000,
    muteTimeoutMs: opts.muteTimeoutMs,
  });
}

async function snapshotOf(idb: IDBFactory, pubkey = ROOT) {
  const db = await openSnapshotDatabase(idb);
  try {
    return await readSnapshot(db, pubkey);
  } finally {
    db.close();
  }
}

const settled = (svc: ReturnType<typeof service>) =>
  vi.waitFor(() => expect(["ready", "error"]).toContain(svc.socialGraphStatus$.value.state), { timeout: 3000 });

async function cleanup(pubkey = ROOT) {
  await retireAccountResources(pubkey);
  finishAccountErasure(pubkey);
}

describe("needsRefresh", () => {
  it("refreshes missing, stale and far-future snapshots only", () => {
    const now = 10 * SOCIAL_GRAPH_MAX_AGE_MS;
    expect(needsRefresh(undefined, now)).toBe(true);
    expect(needsRefresh(now - SOCIAL_GRAPH_MAX_AGE_MS + 1, now)).toBe(false);
    expect(needsRefresh(now - SOCIAL_GRAPH_MAX_AGE_MS, now)).toBe(true);
    expect(needsRefresh(now + 2 * SOCIAL_GRAPH_MAX_AGE_MS, now)).toBe(true);
  });
});

describe("social graph service", () => {
  it("crawls, persists a distance-capped snapshot and restores it without re-crawling", async () => {
    const idb = new IDBFactory();
    const loader = fakeLoader([event(3, ROOT, [A]), event(3, A, [B]), event(3, B, [C])]);
    const first = service({ loader, idb, mutes: event(10000, ROOT, [M]) });
    await first.ensureSocialGraph(ROOT);
    await vi.waitFor(() => expect(loader).toHaveBeenCalledWith({ pubkey: ROOT, relays: ["wss://outbox.example"], distance: 1 }));
    await vi.waitFor(() => expect(first.socialGraphStatus$.value.state).toBe("ready"), { timeout: 3000 });
    const db = await openSnapshotDatabase(idb);
    await vi.waitFor(async () => expect(await readSnapshot(db, ROOT)).toBeDefined());
    db.close();
    const view = first.socialGraph$.value!;
    expect([view.graph.getFollowDistance(A), view.graph.getFollowDistance(B)]).toEqual([1, 2]);
    expect([...view.network].sort()).toEqual([ROOT, A, B].sort());
    expect(view.muted.has(M)).toBe(true);
    expect(view.graph.getMutedByUser(ROOT).has(M)).toBe(true);
    await cleanup();

    const unused = fakeLoader([]);
    const second = service({ loader: unused, idb, now: 1_000_000 + SOCIAL_GRAPH_MAX_AGE_MS - 1 });
    await second.ensureSocialGraph(ROOT);
    const restored = second.socialGraph$.value!.graph;
    expect(unused).not.toHaveBeenCalled();
    expect(second.socialGraphStatus$.value).toMatchObject({ state: "ready", updatedAt: 1_000_000 });
    expect([restored.getFollowDistance(A), restored.getFollowDistance(B)]).toEqual([1, 2]);
    expect(restored.getFollowDistance(C)).toBeGreaterThan(NETWORK_MAX_DISTANCE);
    await cleanup();

    const stale = fakeLoader([]);
    const third = service({ loader: stale, idb, now: 1_000_000 + SOCIAL_GRAPH_MAX_AGE_MS });
    await third.ensureSocialGraph(ROOT);
    await vi.waitFor(() => expect(stale).toHaveBeenCalledOnce());
    await settled(third);
    expect(third.socialGraph$.value!.network.has(B)).toBe(true);
    expect(third.socialGraphStatus$.value).toMatchObject({ state: "ready", updatedAt: 1_000_000 });
    await cleanup();
  });

  it("aborts the crawl and resets when the active account changes", async () => {
    const active$ = new BehaviorSubject<string | undefined>(ROOT);
    const closed = vi.fn();
    const svc = service({ loader: fakeLoader(undefined, { onClose: closed }), idb: new IDBFactory(), active$ });
    await svc.ensureSocialGraph(ROOT);
    await vi.waitFor(() => expect(svc.socialGraphStatus$.value.state).toBe("loading"));
    expect(svc.socialGraph$.value).toBeDefined();
    active$.next(A);
    await vi.waitFor(() => expect(closed).toHaveBeenCalled());
    expect(svc.socialGraph$.value).toBeUndefined();
    expect(svc.socialGraphStatus$.value).toEqual({ state: "idle" });
    await cleanup();
  });

  it("closes through the sign-out barrier", async () => {
    const closed = vi.fn();
    const svc = service({ loader: fakeLoader(undefined, { onClose: closed }), idb: new IDBFactory() });
    await svc.ensureSocialGraph(ROOT);
    await vi.waitFor(() => expect(svc.socialGraphStatus$.value.state).toBe("loading"));
    await retireAccountResources(ROOT);
    expect(closed).toHaveBeenCalled();
    expect(svc.socialGraph$.value).toBeUndefined();
    // A retired account cannot reopen storage until erasure finishes.
    await svc.ensureSocialGraph(ROOT);
    expect(svc.socialGraphStatus$.value.state).toBe("error");
    finishAccountErasure(ROOT);
  });
});

describe("social graph service robustness", () => {
  it("dedupes concurrent calls and refuses accounts that are not active", async () => {
    const active$ = new BehaviorSubject<string | undefined>(ROOT);
    const loader = fakeLoader([event(3, ROOT, [A])]);
    const svc = service({ loader, idb: new IDBFactory(), active$ });
    await Promise.all([svc.ensureSocialGraph(ROOT), svc.ensureSocialGraph(ROOT), svc.ensureSocialGraph(A)]);
    await settled(svc);
    expect(loader).toHaveBeenCalledOnce();
    expect(svc.socialGraph$.value?.root).toBe(ROOT);

    active$.next(A);
    await vi.waitFor(() => expect(svc.socialGraph$.value).toBeUndefined());
    await Promise.all([svc.ensureSocialGraph(A), svc.ensureSocialGraph(ROOT)]);
    expect(svc.socialGraph$.value?.root).toBe(A);
    await vi.waitFor(() => expect(loader).toHaveBeenLastCalledWith(expect.objectContaining({ pubkey: A })));
    await settled(svc);
    await cleanup(A);
    await cleanup();
  });

  it("leaves no record when sign-out lands during the snapshot write", async () => {
    const idb = new IDBFactory();
    const svc = service({ loader: fakeLoader([event(3, ROOT, [A]), event(3, A, [B])]), idb });
    let retired: Promise<void> | undefined;
    const sub = svc.socialGraphStatus$.subscribe((s) => {
      if (s.state === "ready" && !retired) retired = retireAccountResources(ROOT);
    });
    await svc.ensureSocialGraph(ROOT);
    await vi.waitFor(() => expect(retired).toBeDefined(), { timeout: 3000 });
    await retired;
    sub.unsubscribe();
    await eraseAccountData(ROOT, { indexedDB: idb, localStorage: { length: 0, key: () => null, getItem: () => null } as unknown as Storage });
    finishAccountErasure(ROOT);
    // Nothing is written late either.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await snapshotOf(idb)).toBeUndefined();
  });

  it("does not persist an empty or mostly-failed crawl", async () => {
    const idb = new IDBFactory();
    // No kind 3 at all: an ordinary empty graph.
    const empty = service({ loader: fakeLoader([], { final: { requested: 1, missing: 1 } }), idb });
    await empty.ensureSocialGraph(ROOT);
    await settled(empty);
    expect(empty.socialGraphStatus$.value).toMatchObject({ state: "ready" });
    expect(empty.socialGraphStatus$.value.error).toBeUndefined();
    expect(empty.socialGraphStatus$.value.updatedAt).toBeUndefined();
    expect([...empty.socialGraph$.value!.network]).toEqual([ROOT]);
    expect(await snapshotOf(idb)).toBeUndefined();
    await cleanup();

    const partial = service({ loader: fakeLoader([event(3, ROOT, [A, B, C])], { final: { requested: 4, missing: 3 } }), idb });
    await partial.ensureSocialGraph(ROOT);
    await settled(partial);
    expect(partial.socialGraphStatus$.value).toMatchObject({ state: "ready" });
    expect(partial.socialGraph$.value!.network.has(A)).toBe(true);
    expect(await snapshotOf(idb)).toBeUndefined();
    await cleanup();
  });

  it("resets and reports an error when the loader throws", async () => {
    let calls = 0;
    const loader = vi.fn<SocialGraphLoader>(() => {
      calls++;
      throw new Error("loader exploded");
    });
    const svc = service({ loader, idb: new IDBFactory() });
    await svc.ensureSocialGraph(ROOT);
    await vi.waitFor(() => expect(svc.socialGraphStatus$.value).toMatchObject({ state: "error", error: "loader exploded" }));
    // Not stuck crawling: the next visit tries again.
    await svc.ensureSocialGraph(ROOT);
    await vi.waitFor(() => expect(calls).toBe(2));
    await cleanup();
  });

  it("re-crawls on a later call once the snapshot ages out", async () => {
    let now = 1_000_000;
    const loader = fakeLoader([event(3, ROOT, [A])]);
    const idb = new IDBFactory();
    const svc = service({ loader, idb, now: () => now });
    await svc.ensureSocialGraph(ROOT);
    await settled(svc);
    // "ready" is set before the snapshot write; the crawl (which blocks a re-crawl) ends after it.
    await vi.waitFor(async () => expect(await snapshotOf(idb)).toBeDefined(), { timeout: 3000 });
    await svc.ensureSocialGraph(ROOT);
    expect(loader).toHaveBeenCalledOnce();
    now += SOCIAL_GRAPH_MAX_AGE_MS;
    await svc.ensureSocialGraph(ROOT);
    await vi.waitFor(() => expect(loader).toHaveBeenCalledTimes(2));
    await settled(svc);
    await cleanup();
  });

  it("waits for the mute list so a muted follow's list is dropped", async () => {
    const mutes$ = new Subject<NostrEvent | undefined>();
    const loader = fakeLoader([event(3, ROOT, [A, M]), event(3, M, [X]), event(3, A, [B])]);
    const svc = service({ loader, idb: new IDBFactory(), muteList$: mutes$ });
    await svc.ensureSocialGraph(ROOT);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(loader).not.toHaveBeenCalled();
    mutes$.next(event(10000, ROOT, [M]));
    await settled(svc);
    const view = svc.socialGraph$.value!;
    expect(isInNetwork(view, B)).toBe(true);
    expect(isInNetwork(view, M)).toBe(false);
    expect(view.network.has(X)).toBe(false);
    await cleanup();
  });

  it("starts without a mute list after the timeout", async () => {
    const loader = fakeLoader([event(3, ROOT, [A])]);
    const svc = service({ loader, idb: new IDBFactory(), muteList$: NEVER, muteTimeoutMs: 20 });
    await svc.ensureSocialGraph(ROOT);
    await settled(svc);
    expect(isInNetwork(svc.socialGraph$.value, A)).toBe(true);
    await cleanup();
  });

  it("never publishes a view missing known distance-2 users during a crawl", async () => {
    const idb = new IDBFactory();
    const first = service({ loader: fakeLoader([event(3, ROOT, [A]), event(3, A, [B])]), idb });
    await first.ensureSocialGraph(ROOT);
    await vi.waitFor(async () => expect(await snapshotOf(idb)).toBeDefined(), { timeout: 3000 });
    await cleanup();

    const loader = fakeLoader([
      [event(3, ROOT, [A, C])],
      [event(3, A, [B, X]), event(3, C, [M])],
    ], { gap: 600 });
    const svc = service({ loader, idb, now: 1_000_000 + SOCIAL_GRAPH_MAX_AGE_MS });
    const views: NonNullable<typeof svc.socialGraph$.value>[] = [];
    const sub = svc.socialGraph$.subscribe((v) => v && views.push(v));
    await svc.ensureSocialGraph(ROOT);
    await vi.waitFor(() => expect(svc.socialGraphStatus$.value.state).toBe("ready"), { timeout: 4000 });
    sub.unsubscribe();
    expect(views.length).toBeGreaterThanOrEqual(3);
    for (const view of views) expect(view.network.has(B)).toBe(true);
    const versions = views.map((v) => v.version);
    expect(versions).toEqual([...versions].sort((a, b) => a - b));
    expect(new Set(versions).size).toBe(versions.length);
    const last = views.at(-1)!;
    expect([A, B, C, X, M].every((p) => last.network.has(p))).toBe(true);
    expect(last.graph.getFollowDistance(M)).toBe(2);
    await cleanup();
  }, 10_000);
});

describe("account erasure", () => {
  it("removes only the erased account's snapshot", async () => {
    const idb = new IDBFactory();
    const db = await openSnapshotDatabase(idb);
    const { writeSnapshot } = await import("./social-graph");
    for (const root of [ROOT, A]) await writeSnapshot(db, { root, bytes: new Uint8Array([1]), updatedAt: 1 });
    db.close();
    await eraseAccountData(ROOT, { indexedDB: idb, localStorage: { length: 0, key: () => null, getItem: () => null } as unknown as Storage });
    const after = await openSnapshotDatabase(idb);
    expect(await readSnapshot(after, ROOT)).toBeUndefined();
    expect(await readSnapshot(after, A)).toBeDefined();
    after.close();
  });
});
