import { describe, expect, it, vi } from "vitest";
import { createTabLock } from "./tab-lock";
import type { ChannelLike } from "./tab-lock";

/** A minimal in-process Web Locks: exclusive, FIFO, `ifAvailable`, released when the callback's promise settles. */
function fakeLocks() {
  let held = false;
  const waiting: Array<() => void> = [];
  const run = (callback: (lock: unknown) => unknown) => {
    held = true;
    return Promise.resolve().then(() => callback({})).finally(() => {
      held = false;
      waiting.shift()?.();
    });
  };
  return {
    get held() { return held; },
    request(_name: string, options: { ifAvailable?: boolean }, callback: (lock: unknown) => unknown) {
      if (!held) return run(callback);
      if (options.ifAvailable) return Promise.resolve(callback(null));
      return new Promise((resolve) => waiting.push(() => resolve(run(callback))));
    },
  };
}

/** BroadcastChannel semantics: delivered asynchronously to every other member. */
function fakeBus() {
  const members = new Set<ChannelLike>();
  return () => {
    const channel: ChannelLike = {
      onmessage: null,
      postMessage(message) {
        for (const member of members) {
          if (member !== channel) setTimeout(() => member.onmessage?.({ data: message } as MessageEvent));
        }
      },
      close() { members.delete(channel); },
    };
    members.add(channel);
    return channel;
  };
}

function fakeStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

describe("single-tab lock", () => {
  it("boots the first tab and blocks the second", async () => {
    const locks = fakeLocks(), channel = fakeBus(), storage = fakeStorage();
    const a = createTabLock({ locks, channel, storage, id: "a", shutdown: async () => {} });
    const b = createTabLock({ locks, channel, storage, id: "b", shutdown: async () => {} });
    await a.start();
    const bReady = vi.fn();
    void b.start().then(bReady);
    await settle();
    expect(a.state$.value).toBe("active");
    expect(b.state$.value).toBe("blocked");
    expect(bReady).not.toHaveBeenCalled();
  });

  it("hands over only after the holder finished shutting down", async () => {
    const locks = fakeLocks(), channel = fakeBus(), storage = fakeStorage();
    const order: string[] = [];
    let finishShutdown!: () => void;
    const a = createTabLock({
      locks, channel, storage, id: "a",
      shutdown: () => { order.push("shutdown"); return new Promise((resolve) => { finishShutdown = () => { order.push("closed"); resolve(); }; }); },
    });
    const b = createTabLock({ locks, channel, storage, id: "b", shutdown: async () => {} });
    await a.start();
    const bReady = b.start().then(() => order.push("b boots"));
    await settle();
    b.useHere();
    await settle();
    expect(a.state$.value).toBe("yielding");
    expect(b.state$.value).toBe("blocked");
    finishShutdown();
    await bReady;
    expect(order).toEqual(["shutdown", "closed", "b boots"]);
    expect(a.state$.value).toBe("yielded");
    expect(b.state$.value).toBe("active");
  });

  it("takes over automatically when the active tab goes away", async () => {
    const locks = fakeLocks(), channel = fakeBus(), storage = fakeStorage();
    let closeTab!: () => void;
    // Model a closed tab: its lock callback settles without any hand-over.
    void locks.request("accordion:active-tab", {}, () => new Promise<void>((resolve) => { closeTab = resolve; }));
    const b = createTabLock({ locks, channel, storage, id: "b", shutdown: async () => {} });
    const ready = b.start();
    await settle();
    expect(b.state$.value).toBe("blocked");
    closeTab();
    await ready;
    expect(b.state$.value).toBe("active");
  });

  it("gives the lock to the tab that asked, not an earlier waiter", async () => {
    const locks = fakeLocks(), channel = fakeBus(), storage = fakeStorage();
    const a = createTabLock({ locks, channel, storage, id: "a", shutdown: async () => {} });
    const c = createTabLock({ locks, channel, storage, id: "c", shutdown: async () => {} });
    const b = createTabLock({ locks, channel, storage, id: "b", shutdown: async () => {} });
    await a.start();
    void c.start();
    await settle();
    const bReady = b.start();
    await settle();
    b.useHere();
    await bReady;
    expect(b.state$.value).toBe("active");
    expect(c.state$.value).toBe("blocked");
    expect(locks.held).toBe(true);
  });

  it("ignores hand-over requests while not active", async () => {
    const locks = fakeLocks(), channel = fakeBus(), storage = fakeStorage();
    const shutdown = vi.fn(async () => {});
    const a = createTabLock({ locks, channel, storage, id: "a", shutdown: async () => {} });
    const b = createTabLock({ locks, channel, storage, id: "b", shutdown });
    const c = createTabLock({ locks, channel, storage, id: "c", shutdown: async () => {} });
    await a.start();
    void b.start();
    void c.start();
    await settle();
    c.useHere();
    await settle();
    expect(shutdown).not.toHaveBeenCalled();
    expect(b.state$.value).toBe("blocked");
    expect(c.state$.value).toBe("active");
  });

  it("lets the first waiter in when the requesting tab closed before the hand-over", async () => {
    let time = 0;
    const locks = fakeLocks(), channel = fakeBus(), storage = fakeStorage();
    storage.setItem("accordion:active-tab:handoff", JSON.stringify({ to: "gone", id: "h1", at: 0 }));
    let closeTab!: () => void;
    void locks.request("accordion:active-tab", {}, () => new Promise<void>((resolve) => { closeTab = resolve; }));
    const c = createTabLock({ locks, channel, storage, id: "c", now: () => time, passGraceMs: 0, shutdown: async () => {} });
    const ready = c.start();
    await settle();
    closeTab();
    await ready;
    expect(c.state$.value).toBe("active");
    // A stale target from long ago is ignored outright.
    time = 60_000;
    expect(storage.getItem("accordion:active-tab:handoff")).toBeNull();
  });

  it("keeps the active role across a reload of the active tab", async () => {
    const locks = fakeLocks(), channel = fakeBus(), storage = fakeStorage();
    let unload!: () => void;
    // The first life of tab "a": it holds the lock and announces its reload while unloading.
    const first = createTabLock({ locks, channel, storage, id: "a", shutdown: async () => {} });
    void locks.request("accordion:active-tab", {}, () => new Promise<void>((resolve) => { unload = resolve; }));
    const b = createTabLock({ locks, channel, storage, id: "b", passGraceMs: 2000, shutdown: async () => {} });
    void b.start();
    await settle();
    first.state$.next("active");
    first.pageHide();
    unload();
    await settle();
    // The reloaded page has the same tab id and reclaims the lock before the waiter's grace period ends.
    const reloaded = createTabLock({ locks, channel, storage, id: "a", shutdown: async () => {} });
    await reloaded.start();
    expect(reloaded.state$.value).toBe("active");
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(b.state$.value).toBe("blocked");
  });

  it("takes over at once on Use here while waiting out a closed tab's grace period", async () => {
    const locks = fakeLocks(), channel = fakeBus(), storage = fakeStorage();
    let close!: () => void;
    const first = createTabLock({ locks, channel, storage, id: "a", shutdown: async () => {} });
    void locks.request("accordion:active-tab", {}, () => new Promise<void>((resolve) => { close = resolve; }));
    const b = createTabLock({ locks, channel, storage, id: "b", passGraceMs: 60_000, shutdown: async () => {} });
    const ready = b.start();
    await settle();
    first.state$.next("active");
    first.pageHide();
    close();
    await settle();
    expect(b.state$.value).toBe("blocked");
    b.useHere();
    await ready;
    expect(b.state$.value).toBe("active");
  });

  it("runs unguarded without Web Locks", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const tab = createTabLock({ locks: undefined, id: "a", shutdown: async () => {} });
    await tab.start();
    expect(tab.state$.value).toBe("unsupported");
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});
