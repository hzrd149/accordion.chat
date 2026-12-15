import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BehaviorSubject, Subject } from "rxjs";
import type { ConcordDiagnostic } from "@applesauce/concord";
import { renderToStaticMarkup } from "react-dom/server";

const mocks = vi.hoisted(() => ({
  clients: [] as Array<{
    diagnostics$: Subject<ConcordDiagnostic>;
    start: ReturnType<typeof vi.fn>;
    stop: ReturnType<typeof vi.fn>;
    dispose: ReturnType<typeof vi.fn>;
    saveCommunityList: ReturnType<typeof vi.fn>;
    retryStorageCleanup: ReturnType<typeof vi.fn>;
    schedulePurge: ReturnType<typeof vi.fn>;
    communities$: BehaviorSubject<Array<{ material: { community_id: string } }>>;
    communityListDirty$: BehaviorSubject<boolean>;
    getCommunity: ReturnType<typeof vi.fn>;
  }>,
  stores: [] as Array<{ close: ReturnType<typeof vi.fn> }>,
  failDrafts: false,
  order: [] as string[],
}));
vi.mock("../src/nostr", async () => {
  const { BehaviorSubject } = await import("rxjs");
  const active$ = new BehaviorSubject<{ id: string; pubkey: string } | null>(null);
  return { accounts: { active$, get active() { return active$.value; } }, eventStore: {}, pool: {} };
});
vi.mock("@applesauce/concord", async () => {
  const { Subject, BehaviorSubject } = await import("rxjs");
  const store = () => {
    const value = { close: vi.fn(async () => { mocks.order.push("close"); }) };
    mocks.stores.push(value);
    return value;
  };
  return {
    ConcordClient: class {
      diagnostics$ = new Subject<ConcordDiagnostic>();
      start = vi.fn(async () => {});
      stop = vi.fn();
      dispose = vi.fn(() => { mocks.order.push("dispose"); });
      saveCommunityList = vi.fn(async () => {});
      retryStorageCleanup = vi.fn(async () => {});
      schedulePurge = vi.fn(() => vi.fn());
      communities$ = new BehaviorSubject<Array<{ material: { community_id: string } }>>([]);
      communityListDirty$ = new BehaviorSubject(true);
      getCommunity = vi.fn();
      constructor() { mocks.clients.push(this); }
    },
    Envelopes: { createIndexedDBEnvelopeDatabaseFactory: () => vi.fn() },
    Drafts: { createIndexedDBDraftStore: () => {
      if (mocks.failDrafts) throw new Error("drafts unavailable");
      return store();
    } },
    Media: { createIndexedDBMediaStoreFactory: store },
    logger: { extend: vi.fn() },
  };
});
vi.mock("../src/services/concord-storage", () => ({
  createConcordStorage: () => {
    const value = { close: vi.fn(async () => { mocks.order.push("close"); }) };
    mocks.stores.push(value);
    return value;
  },
}));
vi.mock("../src/helpers/concord-uploader", () => ({ createConcordUploader: vi.fn() }));
vi.mock("../src/helpers/concord-decryption-cache", () => ({ createConcordDecryptionCache: vi.fn() }));
vi.mock("../src/services/concord-automation", () => ({ activeConcordAutomation: {} }));
vi.mock("../src/services/signer-activity", () => ({ observeSigner: vi.fn() }));
vi.mock("../src/voice/registry", () => ({ attachVoiceGc: () => vi.fn() }));
vi.mock("../src/services/user-search", () => ({ attachUserIndexGc: () => vi.fn() }));
vi.mock("../src/services/concord-sync-activity", () => ({ observeConcordSync: () => vi.fn() }));
vi.mock("../src/services/preview-pins", () => ({ attachPreviewPins: () => vi.fn() }));
vi.mock("../src/services/concord-media", () => ({
  attachMediaGc: () => vi.fn(), createMediaTransport: vi.fn(), retireLegacyImageCache: async () => {},
}));
// UI uses the same observable snapshot without simulating React's lifecycle.
vi.mock("applesauce-react/hooks", () => ({
  use$: (source: BehaviorSubject<unknown>) => {
    let value: unknown;
    const sub = source.subscribe((next) => { value = next; });
    sub.unsubscribe();
    return value;
  },
}));

import { accounts } from "../src/nostr";
import {
  concordState$, startConcord, stopConcord, retryConcord, syncCommunityKeys,
} from "../src/services/concord";
import type { ConcordState } from "../src/services/concord";
import { finishAccountErasure, retireAccountResources } from "../src/services/account-lifecycle";
import { CommunityListSyncStatus } from "../src/components/CommunityListSyncStatus";

let latest: ConcordState;
// Explicit subscription keeps assertions independent of the React view.
const stateSub = concordState$.subscribe((value) => { latest = value; });
afterEach(async () => {
  stopConcord();
  await flush();
  vi.useRealTimers();
});
const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
function activate(id = "a") {
  // The application uses full accounts; the lifecycle only needs identity here.
  accounts.active$.next({ id, pubkey: id.repeat(64) } as never);
  return mocks.clients.at(-1)!;
}
const html = (pending = false) => renderToStaticMarkup(CommunityListSyncStatus({ pending }));

beforeEach(() => {
  vi.useFakeTimers();
  accounts.active$.next(null as never);
  mocks.clients.length = mocks.stores.length = mocks.order.length = 0;
  mocks.failDrafts = false;
  startConcord();
});

describe("service-owned Concord lifecycle", () => {
  it("starts once independently of UI subscriptions, with single-flight retry", async () => {
    const client = activate();
    startConcord();
    retryConcord();
    expect(mocks.clients).toHaveLength(1);
    expect(client.start).not.toHaveBeenCalled();
    const pending = Promise.withResolvers<void>();
    client.start.mockReturnValueOnce(pending.promise);
    await vi.advanceTimersByTimeAsync(100);
    retryConcord();
    retryConcord();
    await vi.advanceTimersByTimeAsync(100);
    expect(client.start).toHaveBeenCalledTimes(1);
    pending.reject(new Error("signer denied"));
    await flush();
    expect(latest.error).toBe("signer denied");
    retryConcord();
    await vi.advanceTimersByTimeAsync(100);
    expect(latest.status).toBe("ready");
  });

  it("cancels delayed starts and ignores late startup results after switching", async () => {
    const first = activate();
    const second = activate("b");
    expect(first.dispose).toHaveBeenCalledTimes(1);
    const pending = Promise.withResolvers<void>();
    second.start.mockReturnValueOnce(pending.promise);
    await vi.advanceTimersByTimeAsync(100);
    const third = activate("c");
    pending.reject(new Error("old failure"));
    await flush();
    await vi.advanceTimersByTimeAsync(100);
    expect(first.start).not.toHaveBeenCalled();
    expect(second.dispose).toHaveBeenCalledTimes(1);
    expect(latest.client).toBe(third);
    expect(latest.status).toBe("ready");
    expect(latest.error).toBeUndefined();
  });

  it("registers an awaited logout barrier and disposes before closing all adapters", async () => {
    const client = activate();
    const pending = Promise.withResolvers<void>();
    mocks.stores[0].close.mockImplementationOnce(async () => {
      mocks.order.push("close");
      await pending.promise;
    });
    let closed = false;
    const retirement = retireAccountResources("a".repeat(64)).then(() => { closed = true; });
    await flush();
    expect(closed).toBe(false);
    expect(client.dispose).toHaveBeenCalledTimes(1);
    expect(mocks.order).toEqual(["dispose", "close", "close", "close"]);
    pending.resolve();
    await retirement;
    retryConcord();
    await vi.advanceTimersByTimeAsync(100);
    expect(client.start).not.toHaveBeenCalled();
    stopConcord();
    await flush();
    expect(client.dispose).toHaveBeenCalledTimes(1);
    finishAccountErasure("a".repeat(64));
  });

  it("closes partial construction and allows recovery", async () => {
    mocks.failDrafts = true;
    activate();
    await flush();
    expect(latest.error).toBe("drafts unavailable");
    expect(mocks.stores).toHaveLength(0);
    mocks.failDrafts = false;
    retryConcord();
    await vi.advanceTimersByTimeAsync(100);
    expect(latest.status).toBe("ready");
  });

  it("drains disposed communities before closing storage or completing logout", async () => {
    const client = activate();
    const pending = Promise.withResolvers<{ status: "settled" }>();
    const drain = vi.fn(() => {
      mocks.order.push("drain");
      return pending.promise;
    });
    client.communities$.next([{ material: { community_id: "community" } }]);
    client.getCommunity.mockReturnValue({ drain });
    client.dispose.mockImplementationOnce(() => {
      mocks.order.push("dispose");
      client.communities$.next([]);
      client.getCommunity.mockReturnValue(undefined);
    });
    let closed = false;
    const retirement = retireAccountResources("a".repeat(64)).then(() => { closed = true; });
    await flush();
    expect(mocks.order).toEqual(["dispose", "drain"]);
    expect(closed).toBe(false);
    expect(mocks.stores.every((store) => store.close.mock.calls.length === 0)).toBe(true);
    pending.resolve({ status: "settled" });
    await retirement;
    expect(mocks.order).toEqual(["dispose", "drain", "close", "close", "close"]);
    finishAccountErasure("a".repeat(64));
  });

  it("keeps key-sync operations single-flight and ignores retired completions", async () => {
    const client = activate();
    const pending = Promise.withResolvers<void>();
    client.saveCommunityList.mockReturnValue(pending.promise);
    const request = syncCommunityKeys();
    await syncCommunityKeys();
    expect(client.saveCommunityList).toHaveBeenCalledTimes(1);
    activate("b");
    pending.reject(new Error("old sync"));
    await request;
    expect(latest.syncing).toBe(false);
    expect(latest.syncError).toBeUndefined();
  });

  it("refuses to close external storage or complete logout when admitted work is incomplete", async () => {
    const client = activate();
    const drain = vi.fn().mockResolvedValue({ status: "incomplete", operationIds: ["pending-write"] });
    client.communities$.next([{ material: { community_id: "community" } }]);
    client.getCommunity.mockReturnValue({ drain });
    await expect(retireAccountResources("a".repeat(64))).rejects.toThrow("Could not close account storage");
    await expect(retireAccountResources("a".repeat(64))).rejects.toThrow("Could not close account storage");
    expect(mocks.stores.every((store) => store.close.mock.calls.length === 0)).toBe(true);
    drain.mockResolvedValue({ status: "settled" });
    await retireAccountResources("a".repeat(64));
    expect(drain).toHaveBeenCalledTimes(3);
    expect(mocks.stores.every((store) => store.close.mock.calls.length === 1)).toBe(true);
    finishAccountErasure("a".repeat(64));
  });
});

describe("operation-owned community key sync", () => {
  it("does not collect diagnostic history or infer deletion failures", () => {
    const client = activate();
    const before = latest;
    for (let i = 0; i < 10; i++) client.diagnostics$.next({
      stage: "storage-cleanup", error: "authority envelope was not durable: rejected", communityId: "community",
    });
    expect(latest).toBe(before);
    expect(latest).not.toHaveProperty("diagnostics");
    expect(latest).not.toHaveProperty("cleanup");
    expect(client.diagnostics$.observed).toBe(false);
    expect(client.retryStorageCleanup).not.toHaveBeenCalled();
    expect(html()).toBe("");
  });

  it("shows pending changes and the current write in progress, with single-flight retry", async () => {
    const client = activate();
    expect(html(true)).toContain("Sync keys");
    const pending = Promise.withResolvers<void>();
    client.saveCommunityList.mockReturnValueOnce(pending.promise);
    const request = syncCommunityKeys();
    await syncCommunityKeys();
    expect(client.saveCommunityList).toHaveBeenCalledTimes(1);
    expect(html(true)).toContain("Syncing keys");
    expect(html(true)).toContain("disabled");
    pending.resolve();
    await request;
    expect(latest.syncing).toBe(false);
    expect(html()).toBe("");
  });

  it("replaces a failed write's error and clears it after successful retry", async () => {
    const client = activate();
    client.saveCommunityList.mockRejectedValueOnce(new Error("first write failed"));
    await syncCommunityKeys();
    expect(html()).toContain("Key sync failed: first write failed");
    client.saveCommunityList.mockRejectedValueOnce(new Error("second write failed"));
    await syncCommunityKeys();
    expect(html()).toContain("second write failed");
    expect(html()).not.toContain("first write failed");
    await syncCommunityKeys();
    expect(html()).toBe("");
  });

  it("clears a failed list write when the SDK reports that pending changes were published", async () => {
    const client = activate();
    client.saveCommunityList.mockRejectedValueOnce(new Error("publication failed"));
    await syncCommunityKeys();
    expect(html()).toContain("publication failed");
    client.communityListDirty$.next(false);
    expect(latest.syncError).toBeUndefined();
    expect(html()).toBe("");
  });

  it.each(["resolve", "reject"])("isolates account switches from a late key write %s", async (outcome) => {
    const old = activate();
    const pending = Promise.withResolvers<void>();
    old.saveCommunityList.mockReturnValueOnce(pending.promise);
    const request = syncCommunityKeys();
    const next = activate("b");
    next.saveCommunityList.mockRejectedValueOnce(new Error("next account write failed"));
    await syncCommunityKeys();
    if (outcome === "resolve") pending.resolve();
    else pending.reject(new Error("old write failed"));
    await request;
    expect(html()).toContain("next account write failed");
    expect(html()).not.toContain("old write failed");
    expect(old.diagnostics$.observed).toBe(false);
  });
});

// Keep the shared snapshot subscription for this module's test lifetime only.
afterAll(() => stateSub.unsubscribe());
