/**
 * Single active tab. The app boots only while it holds the `accordion:active-tab` Web Lock, so two tabs never open
 * account, Concord, DM, IndexedDB or SQLite storage at the same time.
 *
 * - A tab that finds the lock held shows a notice and queues for the lock. It boots once it is granted: when the
 *   active tab closes, the first waiting tab takes over automatically. The unloading active tab marks itself as the
 *   hand-over target, so a reload keeps its role; after a close, waiters take over after a grace period (or at once
 *   on "Use here").
 * - "Use here" asks the active tab over BroadcastChannel to hand over. The active tab records who the hand-over is
 *   for (localStorage, readable synchronously by every tab), shuts its storage down cleanly, and only then releases
 *   the lock. Another waiter granted the lock first passes it on once, so the requesting tab wins.
 * - Without Web Locks the tab runs unguarded (logged).
 */
import { BehaviorSubject } from "rxjs";

export type TabLockState = "pending" | "active" | "blocked" | "yielding" | "yielded" | "unsupported";

type Message = { type: "take"; from: string };

export interface ChannelLike {
  postMessage(message: Message): void;
  onmessage: ((event: MessageEvent<Message>) => void) | null;
  close(): void;
}

type LockRequest = (name: string, options: { ifAvailable?: boolean }, callback: (lock: unknown) => unknown) => Promise<unknown>;
type HandoffStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export interface TabLockOptions {
  locks?: { request: LockRequest } | undefined;
  channel?: (name: string) => ChannelLike | undefined;
  storage?: HandoffStorage;
  id?: string;
  name?: string;
  now?: () => number;
  /** How long a waiter that passed the lock on waits for the hand-over target before queueing again. */
  passGraceMs?: number;
  /** Closes every account, client and storage resource; awaited before the lock is released. */
  shutdown: () => Promise<void>;
}

export const TAB_LOCK_NAME = "accordion:active-tab";
/** A hand-over target older than this belongs to a tab that never claimed it. */
const HANDOFF_TTL_MS = 30_000;

interface Handoff { to: string; id: string; at: number }

export function createTabLock(options: TabLockOptions) {
  const name = options.name ?? TAB_LOCK_NAME;
  const handoffKey = `${name}:handoff`;
  const id = options.id ?? crypto.randomUUID();
  const now = options.now ?? Date.now;
  const storage = options.storage;
  const state$ = new BehaviorSubject<TabLockState>("pending");
  let channel: ChannelLike | undefined;
  let release: (() => void) | undefined;
  const passed = new Set<string>();
  let granted!: () => void;
  const ready = new Promise<void>((resolve) => { granted = resolve; });

  const readHandoff = (): Handoff | undefined => {
    try {
      const value = JSON.parse(storage?.getItem(handoffKey) ?? "null") as Handoff | null;
      return value && now() - value.at < HANDOFF_TTL_MS ? value : undefined;
    } catch { return undefined; }
  };
  const clearHandoff = () => { try { storage?.removeItem(handoffKey); } catch { /* Best effort. */ } };

  const hold = () => new Promise<void>((resolve) => {
    release = resolve;
    clearHandoff();
    state$.next("active");
    granted();
  });

  /** Wait in line again once the hand-over's target claimed the lock, or after a grace period if it never does. */
  let requeueNow: (() => void) | undefined;
  const requeueAfter = (handoff: Handoff) => {
    const deadline = now() + (options.passGraceMs ?? 10_000);
    let timer: ReturnType<typeof setTimeout>;
    const requeue = () => {
      clearTimeout(timer);
      requeueNow = undefined;
      queue();
    };
    const check = () => {
      if (readHandoff()?.id !== handoff.id || now() >= deadline) requeue();
      else timer = setTimeout(check, 100);
    };
    requeueNow = requeue;
    timer = setTimeout(check, 100);
  };

  const queue = () => {
    void options.locks!.request(name, {}, () => {
      // The hand-over is meant for another tab (a waiter that asked, or the active tab reloading): pass once.
      const handoff = readHandoff();
      if (handoff && handoff.to !== id && !passed.has(handoff.id)) {
        passed.add(handoff.id);
        requeueAfter(handoff);
        return undefined;
      }
      return hold();
    });
  };

  const writeHandoff = (to: string) => {
    try { storage?.setItem(handoffKey, JSON.stringify({ to, id: crypto.randomUUID(), at: now() } satisfies Handoff)); }
    catch { /* Without it the first waiter wins, which is still a single tab. */ }
  };

  async function yieldTo(from: string) {
    state$.next("yielding");
    writeHandoff(from);
    try { await options.shutdown(); }
    catch (error) { console.warn("Storage did not shut down cleanly before handing over", error); }
    const done = release;
    release = undefined;
    state$.next("yielded");
    done?.();
  }

  return {
    id,
    state$,
    /** Resolves when this tab may open storage: it holds the lock, or Web Locks are unavailable. */
    start(): Promise<void> {
      if (!options.locks) {
        console.warn("Web Locks are unavailable: Accordion cannot prevent a second tab from opening its storage");
        state$.next("unsupported");
        granted();
        return ready;
      }
      channel = options.channel?.(name);
      if (channel) {
        channel.onmessage = ({ data }) => {
          if (data?.type === "take" && data.from !== id && state$.value === "active") void yieldTo(data.from);
        };
      }
      void options.locks.request(name, { ifAvailable: true }, (lock) => {
        if (lock) return hold();
        state$.next("blocked");
        queue();
        return undefined;
      });
      return ready;
    },
    /** Asks the active tab to shut down and hand over; this tab boots once it is granted the lock. */
    useHere() {
      if (state$.value !== "blocked") return;
      // Waiting out another tab's reload grace: the user chose this tab, so stand in line right away.
      if (requeueNow) requeueNow();
      else channel?.postMessage({ type: "take", from: id });
    },
    /**
     * The page is unloading. If it is a reload, the same tab id (kept in sessionStorage) comes back and reclaims the
     * active role; waiters hold off for the grace period. If the tab closed, the first waiter takes over after it.
     */
    pageHide() {
      if (state$.value === "active") writeHandoff(id);
    },
  };
}

export function browserTabLock(shutdown: () => Promise<void>) {
  let storage: HandoffStorage | undefined;
  let id: string | undefined;
  const idKey = "accordion:tab-id";
  try {
    storage = globalThis.localStorage;
    // sessionStorage survives a reload of this tab only. The id is written just while unloading, so a duplicated
    // tab (which copies sessionStorage) never shares a live tab's id.
    id = sessionStorage.getItem(idKey) ?? undefined;
    sessionStorage.removeItem(idKey);
  } catch { /* Storage may be unavailable; fall back to a fresh id. */ }
  const lock = createTabLock({
    locks: typeof navigator !== "undefined" ? navigator.locks as unknown as { request: LockRequest } | undefined : undefined,
    channel: (name) => typeof BroadcastChannel === "function" ? new BroadcastChannel(name) as unknown as ChannelLike : undefined,
    storage, id, shutdown,
  });
  const unloading = () => {
    lock.pageHide();
    try { sessionStorage.setItem(idKey, lock.id); } catch { /* A reload then starts as a new tab. */ }
  };
  // Firefox can release the lock before `pagehide` fires, so also mark the hand-over at `beforeunload`.
  addEventListener("beforeunload", unloading);
  addEventListener("pagehide", unloading);
  return lock;
}
