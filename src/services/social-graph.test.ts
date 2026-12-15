import { describe, expect, it, vi } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { BehaviorSubject, filter, map, NEVER, Observable, of, share } from "rxjs";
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
  createSocialGraphService, needsRefresh, openSnapshotDatabase, readSnapshot, SOCIAL_GRAPH_MAX_AGE_MS,
} = await import("./social-graph");
const { retireAccountResources, finishAccountErasure } = await import("./account-lifecycle");
const { eraseAccountData } = await import("../helpers/account-erasure");
const { NETWORK_MAX_DISTANCE } = await import("../helpers/discover");

const pk = (n: number) => n.toString(16).padStart(64, "0");
const ROOT = pk(1), A = pk(2), B = pk(3), C = pk(4), M = pk(5);
let created = 1000;
const event = (kind: number, author: string, ps: string[]): NostrEvent =>
  ({ id: pk(created), pubkey: author, created_at: created++, kind, tags: ps.map((p) => ["p", p]), content: "", sig: "" });

const status = (found: number, done: boolean): SocialGraphStatus =>
  ({ requested: found, found, missing: 0, queued: 0, inFlight: done ? 0 : 1, done, relays: {} });

/** A loader whose one shared run emits `events` then completes, or never ends when `events` is undefined. */
function fakeLoader(events?: NostrEvent[], onClose?: () => void) {
  return vi.fn<SocialGraphLoader>(() => {
    const run$ = new Observable<{ event?: NostrEvent; status?: SocialGraphStatus }>((sub) => {
      sub.next({ status: status(0, false) });
      const timer = events && setTimeout(() => {
        for (const e of events) sub.next({ event: e });
        sub.next({ status: status(events.length, true) });
        sub.complete();
      });
      return () => { clearTimeout(timer); onClose?.(); };
    }).pipe(share());
    return {
      events$: run$.pipe(filter((m) => !!m.event), map((m) => m.event!)),
      status$: run$.pipe(filter((m) => !!m.status), map((m) => m.status!)),
    };
  });
}

function service(opts: { loader: SocialGraphLoader; idb: IDBFactory; now?: number; active$?: Observable<string | undefined>; mutes?: NostrEvent }) {
  return createSocialGraphService({
    loader: opts.loader,
    indexedDB: () => opts.idb,
    outboxes: async () => ["wss://outbox.example"],
    muteList$: () => of(opts.mutes),
    activePubkey$: opts.active$ ?? of(ROOT),
    now: () => opts.now ?? 1_000_000,
  });
}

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
    expect(loader).toHaveBeenCalledWith({ pubkey: ROOT, relays: ["wss://outbox.example"], distance: 1 });
    await vi.waitFor(() => expect(first.socialGraphStatus$.value.state).toBe("ready"), { timeout: 3000 });
    const db = await openSnapshotDatabase(idb);
    await vi.waitFor(async () => expect(await readSnapshot(db, ROOT)).toBeDefined());
    db.close();
    const graph = first.socialGraph$.value!;
    expect([graph.getFollowDistance(A), graph.getFollowDistance(B)]).toEqual([1, 2]);
    expect(graph.getMutedByUser(ROOT).has(M)).toBe(true);
    await cleanup();

    const unused = fakeLoader([]);
    const second = service({ loader: unused, idb, now: 1_000_000 + SOCIAL_GRAPH_MAX_AGE_MS - 1 });
    await second.ensureSocialGraph(ROOT);
    const restored = second.socialGraph$.value!;
    expect(unused).not.toHaveBeenCalled();
    expect(second.socialGraphStatus$.value).toMatchObject({ state: "ready", updatedAt: 1_000_000 });
    expect([restored.getFollowDistance(A), restored.getFollowDistance(B)]).toEqual([1, 2]);
    expect(restored.getFollowDistance(C)).toBeGreaterThan(NETWORK_MAX_DISTANCE);
    await cleanup();

    const stale = fakeLoader([]);
    const third = service({ loader: stale, idb, now: 1_000_000 + SOCIAL_GRAPH_MAX_AGE_MS });
    await third.ensureSocialGraph(ROOT);
    expect(stale).toHaveBeenCalledOnce();
    expect(third.socialGraph$.value!.getFollowDistance(B)).toBe(2);
    await cleanup();
  });

  it("aborts the crawl and resets when the active account changes", async () => {
    const active$ = new BehaviorSubject<string | undefined>(ROOT);
    const closed = vi.fn();
    const svc = service({ loader: fakeLoader(undefined, closed), idb: new IDBFactory(), active$ });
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
    const svc = service({ loader: fakeLoader(undefined, closed), idb: new IDBFactory() });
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
