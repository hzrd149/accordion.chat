/**
 * The viewer's follow graph for Discover's Network scope: follows + 1 hop
 * (graph distance ≤ `NETWORK_MAX_DISTANCE`). Loaded lazily by `ensureSocialGraph`
 * on the first Discover visit, never at boot, with applesauce's social graph
 * loader into a `nostr-social-graph` `SocialGraph`.
 *
 * A binary snapshot per account lives in IndexedDB `accordion:social-graph`
 * and is refreshed by a full crawl at most every 24 h. The connection opens
 * only from `ensureSocialGraph` (after the tab lock, since only `boot.tsx`
 * reaches this module), is an account resource closed by `shutdown()` and
 * sign-out, and its record is removed by `eraseAccountData`.
 */
import { castUser } from "applesauce-common/casts";
import { createSocialGraphLoader, type SocialGraphLoader, type SocialGraphStatus } from "applesauce-loaders/loaders";
import type { NostrEvent } from "applesauce-core/helpers/event";
import { SocialGraph } from "nostr-social-graph";
import {
  auditTime, BehaviorSubject, concatMap, distinctUntilChanged, endWith, map, Subscription, tap,
  type Observable,
} from "rxjs";
import { NETWORK_MAX_DISTANCE } from "../helpers/discover";
import { accounts, eventStore, LOOKUP_RELAYS, pool } from "../nostr";
import { accountStorageLease, registerAccountResource } from "./account-lifecycle";

export const SOCIAL_GRAPH_DB = "accordion:social-graph";
export const SOCIAL_GRAPH_STORE = "snapshots";
/** A saved snapshot younger than this is used as is. */
export const SOCIAL_GRAPH_MAX_AGE_MS = 24 * 60 * 60 * 1000;
/** Follow hops the loader walks from the root: root + follows' lists give distances 0, 1 and 2. */
const CRAWL_HOPS = NETWORK_MAX_DISTANCE - 1;
const MUTE_LIST_KIND = 10000;
const OUTBOX_TIMEOUT_MS = 3000;
const MUTE_TIMEOUT_MS = 3000;
/** A crawl missing more than this share of the requested lists is not saved. */
const MAX_MISSING_RATIO = 0.2;
/** Caps hub accounts' follow lists in the saved snapshot. */
const SNAPSHOT_MAX_EDGES_PER_NODE = 1000;

/** One IndexedDB record, keyed by the account pubkey. */
export interface SocialGraphSnapshot {
  root: string;
  bytes: Uint8Array;
  /** Unix milliseconds of the crawl that produced it. */
  updatedAt: number;
}

export interface SocialGraphServiceStatus {
  state: "idle" | "restoring" | "loading" | "ready" | "error";
  /** The running or last crawl's loader progress. */
  progress?: SocialGraphStatus;
  /** Unix milliseconds of the graph's last complete crawl. */
  updatedAt?: number;
  error?: string;
}

/** The read-only graph surface `inNetwork` (helpers/discover.ts) needs. */
export type SocialGraphReader = Pick<SocialGraph, "getRoot" | "getFollowDistance" | "getMutedByUser">;

/**
 * An immutable view of the viewer's network, derived once per recalculation.
 * Consumers never touch the live `SocialGraph`, which keeps changing during a crawl.
 */
export interface SocialGraphView {
  root: string;
  /** Increments with every publish, so each value is a new object. */
  version: number;
  /** Pubkeys at follow distance ≤ `NETWORK_MAX_DISTANCE`, the root included; mutes not removed. */
  network: ReadonlySet<string>;
  /** Pubkeys on the viewer's public mute list. */
  muted: ReadonlySet<string>;
  /** Users known to the graph (developer diagnostics). */
  users: number;
  /** A frozen reader over the sets above, for `inNetwork(view.graph, pk, viewer, view.muted)`. */
  graph: SocialGraphReader;
}

/** The Network-scope trust check: the viewer, or anyone within the network the viewer has not muted. */
export function isInNetwork(view: SocialGraphView | undefined, pubkey: string): boolean {
  if (!view) return false;
  return pubkey === view.root || (view.network.has(pubkey) && !view.muted.has(pubkey));
}

function deriveView(graph: SocialGraph, root: string, version: number): SocialGraphView {
  const distances = new Map<string, number>([[root, 0]]);
  for (let distance = 1; distance <= NETWORK_MAX_DISTANCE; distance++) {
    for (const pubkey of graph.getUsersByFollowDistance(distance)) if (!distances.has(pubkey)) distances.set(pubkey, distance);
  }
  const network: ReadonlySet<string> = new Set(distances.keys());
  const muted = graph.getMutedByUser(root);
  const none = new Set<string>();
  const reader: SocialGraphReader = Object.freeze({
    getRoot: () => root,
    getFollowDistance: (pubkey: string) => distances.get(pubkey) ?? 1000,
    getMutedByUser: (user: string) => new Set(user === root ? muted : none),
  });
  return Object.freeze({ root, version, network, muted: muted as ReadonlySet<string>, users: graph.size().users, graph: reader });
}

/** Whether a snapshot from `updatedAt` must be re-crawled. */
export function needsRefresh(updatedAt: number | undefined, now: number, maxAge = SOCIAL_GRAPH_MAX_AGE_MS) {
  return updatedAt === undefined || !(now - updatedAt < maxAge) || updatedAt > now + maxAge;
}

/** The library logs every recalculation to the console by default. */
const recalculate = (graph: SocialGraph) => graph.recalculateFollowDistances(1_000, 100_000, () => {});

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export function openSnapshotDatabase(factory: IDBFactory): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = factory.open(SOCIAL_GRAPH_DB, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(SOCIAL_GRAPH_STORE)) req.result.createObjectStore(SOCIAL_GRAPH_STORE);
    };
    req.onsuccess = () => {
      // Never block a later schema upgrade or database deletion.
      req.result.onversionchange = () => req.result.close();
      resolve(req.result);
    };
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error("Social graph storage is blocked by another tab"));
  });
}

export async function readSnapshot(db: IDBDatabase, pubkey: string): Promise<SocialGraphSnapshot | undefined> {
  const value: unknown = await request(db.transaction(SOCIAL_GRAPH_STORE).objectStore(SOCIAL_GRAPH_STORE).get(pubkey));
  if (!value || typeof value !== "object") return undefined;
  const { root, bytes, updatedAt } = value as Partial<SocialGraphSnapshot>;
  if (root !== pubkey || !(bytes instanceof Uint8Array) || typeof updatedAt !== "number") return undefined;
  return { root, bytes, updatedAt };
}

export function writeSnapshot(db: IDBDatabase, snapshot: SocialGraphSnapshot): Promise<void> {
  const tx = db.transaction(SOCIAL_GRAPH_STORE, "readwrite");
  tx.objectStore(SOCIAL_GRAPH_STORE).put(snapshot, snapshot.root);
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error("Social graph snapshot write aborted"));
    tx.onerror = () => reject(tx.error ?? new Error("Social graph snapshot write failed"));
  });
}

export interface SocialGraphDeps {
  loader: SocialGraphLoader;
  indexedDB: () => IDBFactory;
  /** The account's own NIP-65 write relays; the loader adds the lookup relays. */
  outboxes: (pubkey: string) => Promise<string[]>;
  muteList$: (pubkey: string) => Observable<NostrEvent | undefined>;
  /** The active account's pubkey; a change away from the loaded account resets the service. */
  activePubkey$: Observable<string | undefined>;
  now: () => number;
  /** How long a crawl waits for the viewer's mute list before starting without it. */
  muteTimeoutMs?: number;
}

interface Session {
  pubkey: string;
  closed: boolean;
  graph?: SocialGraph;
  db?: Promise<IDBDatabase>;
  updatedAt?: number;
  crawling: boolean;
  /** Events waiting for the next serialized apply + recalculation. */
  pending: NostrEvent[];
  /** The serialized mutate-then-recalculate chain; the graph is never mutated during a recalculation. */
  chain: Promise<void>;
  /** Settles once the first mute list was applied, the mute source ended, or the timeout passed. */
  mutesReady: Promise<void>;
  subscriptions: Subscription;
  ready: Promise<void>;
  close: () => Promise<void>;
}

const message = (error: unknown) => error instanceof Error ? error.message : String(error);

export function createSocialGraphService(deps: SocialGraphDeps) {
  const socialGraph$ = new BehaviorSubject<SocialGraphView | undefined>(undefined);
  const socialGraphStatus$ = new BehaviorSubject<SocialGraphServiceStatus>({ state: "idle" });
  let session: Session | undefined;
  let watching: Subscription | undefined;
  let active: string | undefined;
  let version = 0;

  const setStatus = (owner: Session, status: SocialGraphServiceStatus) => {
    if (owner === session && !owner.closed) socialGraphStatus$.next(status);
  };
  /** Only called between recalculations, so the copied sets are always complete. */
  const publish = (owner: Session) => {
    if (owner !== session || owner.closed || !owner.graph) return;
    socialGraph$.next(deriveView(owner.graph, owner.pubkey, ++version));
  };

  async function dispose(owner: Session) {
    owner.closed = true;
    owner.subscriptions.unsubscribe();
    if (owner === session) {
      session = undefined;
      socialGraph$.next(undefined);
      socialGraphStatus$.next({ state: "idle" });
    }
    const db = await owner.db?.catch(() => undefined);
    db?.close();
  }

  /** Apply every queued event in one synchronous step, then recalculate and publish. */
  function flush(owner: Session): Promise<void> {
    const next = owner.chain.then(async () => {
      const graph = owner.graph;
      if (owner.closed || !graph || !owner.pending.length) return;
      // Mute lists first, so a muted follow's contact list in the same batch is dropped.
      const batch = owner.pending.splice(0).sort((a, b) => (a.kind === MUTE_LIST_KIND ? 0 : 1) - (b.kind === MUTE_LIST_KIND ? 0 : 1));
      // Every author the loader returns is inside the crawl, so accept them before their distance is known.
      if (!graph.handleEvent(batch, true)) return;
      await recalculate(graph);
      publish(owner);
    });
    owner.chain = next.catch(() => {});
    return next;
  }

  async function persist(owner: Session, graph: SocialGraph, updatedAt: number) {
    const lease = accountStorageLease(owner.pubkey);
    try {
      const bytes = await graph.toBinary(undefined, undefined, NETWORK_MAX_DISTANCE, SNAPSHOT_MAX_EDGES_PER_NODE);
      const db = await owner.db;
      // Checked and tracked in one synchronous step: sign-out either refuses the write or awaits it.
      lease();
      if (owner.closed || !db) return;
      await lease.track(writeSnapshot(db, { root: owner.pubkey, bytes, updatedAt }));
    } catch (error) {
      if (!owner.closed) console.warn("Could not save the social graph", error);
    }
  }

  async function crawl(owner: Session) {
    if (owner.closed || owner.crawling || !owner.graph) return;
    const graph = owner.graph;
    owner.crawling = true;
    let progress: SocialGraphStatus | undefined;
    try {
      setStatus(owner, { state: "loading", updatedAt: owner.updatedAt });
      await owner.mutesReady;
      const relays = await deps.outboxes(owner.pubkey).catch(() => [] as string[]);
      if (owner.closed) return;
      const run = new Subscription();
      owner.subscriptions.add(run);
      await new Promise<void>((resolve, reject) => {
        // Closing the session ends the run, which settles this wait.
        run.add(() => resolve());
        const { events$, status$ } = deps.loader({ pubkey: owner.pubkey, relays, distance: CRAWL_HOPS });
        // Both in the same tick so they share one load.
        run.add(status$.subscribe({
          next: (status) => {
            progress = status;
            setStatus(owner, { state: "loading", progress, updatedAt: owner.updatedAt });
          },
          error: reject,
        }));
        run.add(events$.pipe(
          tap((event) => owner.pending.push(event)),
          auditTime(500),
          map(() => undefined),
          endWith(undefined),
          concatMap(() => flush(owner)),
        ).subscribe({ complete: () => resolve(), error: reject }));
      }).finally(() => {
        owner.subscriptions.remove(run);
        run.unsubscribe();
      });
      if (owner.closed) return;
      // A crawl that missed most lists (relay failures) is kept in memory but not saved,
      // so the next visit crawls again; an account with no follow list just ends empty.
      if (progress && progress.found > 0 && progress.missing <= progress.requested * MAX_MISSING_RATIO) {
        owner.updatedAt = deps.now();
        setStatus(owner, { state: "ready", progress, updatedAt: owner.updatedAt });
        await persist(owner, graph, owner.updatedAt);
      } else {
        setStatus(owner, { state: "ready", progress, updatedAt: owner.updatedAt });
      }
    } catch (error) {
      setStatus(owner, { state: owner.updatedAt ? "ready" : "error", progress, updatedAt: owner.updatedAt, error: message(error) });
    } finally {
      owner.crawling = false;
    }
  }

  function watchMutes(owner: Session) {
    let settle!: () => void;
    owner.mutesReady = new Promise<void>((resolve) => { settle = resolve; });
    const timer = setTimeout(settle, deps.muteTimeoutMs ?? MUTE_TIMEOUT_MS);
    const done = () => { clearTimeout(timer); settle(); };
    owner.subscriptions.add(done);
    // Public mute-list entries exclude authors the viewer muted from Network listings.
    owner.subscriptions.add(deps.muteList$(owner.pubkey).subscribe({
      next: (event) => {
        if (!event) return;
        owner.pending.push(event);
        void flush(owner).catch((error: unknown) => console.warn("Could not apply the mute list", error)).finally(done);
      },
      error: (error: unknown) => {
        console.warn("Could not load the mute list", error);
        done();
      },
      complete: () => void owner.chain.then(done),
    }));
  }

  async function start(owner: Session) {
    const lease = accountStorageLease(owner.pubkey);
    setStatus(owner, { state: "restoring" });
    owner.db = openSnapshotDatabase(deps.indexedDB());
    let snapshot: SocialGraphSnapshot | undefined;
    try {
      const db = await owner.db;
      lease();
      snapshot = await readSnapshot(db, owner.pubkey);
    } catch (error) {
      if (owner.closed) return;
      console.warn("Could not restore the social graph", error);
    }
    if (owner.closed) return;
    let graph: SocialGraph | undefined;
    if (snapshot) {
      try {
        graph = await SocialGraph.fromBinary(owner.pubkey, snapshot.bytes);
        await recalculate(graph);
        owner.updatedAt = snapshot.updatedAt;
      } catch (error) {
        console.warn("Discarding an unreadable social graph snapshot", error);
        graph = undefined;
      }
    }
    if (owner.closed) return;
    owner.graph = graph ?? new SocialGraph(owner.pubkey);
    publish(owner);
    watchMutes(owner);
    if (needsRefresh(owner.updatedAt, deps.now())) void crawl(owner);
    else setStatus(owner, { state: "ready", updatedAt: owner.updatedAt });
  }

  /** Start (once per account) restoring and, when stale, crawling the viewer's graph. */
  function ensureSocialGraph(pubkey: string): Promise<void> {
    watching ??= deps.activePubkey$.pipe(distinctUntilChanged()).subscribe({
      next: (value) => {
        active = value;
        if (session && session.pubkey !== value) void session.close().catch(console.warn);
      },
      error: (error: unknown) => console.warn("Social graph lost the active account", error),
    });
    // Only the active account's graph may load: a stale caller must not open storage for another account.
    if (pubkey !== active) return Promise.resolve();
    if (session?.pubkey === pubkey && !session.closed) {
      const owner = session;
      // A long-lived tab re-crawls once the snapshot ages out.
      return owner.ready.then(() => {
        if (!owner.crawling && needsRefresh(owner.updatedAt, deps.now())) void crawl(owner);
      });
    }
    if (session) void session.close().catch(console.warn);
    const owner: Session = {
      pubkey, closed: false, crawling: false, pending: [], chain: Promise.resolve(), mutesReady: Promise.resolve(),
      subscriptions: new Subscription(), ready: Promise.resolve(), close: () => dispose(owner),
    };
    try {
      owner.close = registerAccountResource(pubkey, () => dispose(owner));
    } catch (error) {
      socialGraphStatus$.next({ state: "error", error: message(error) });
      return Promise.resolve();
    }
    session = owner;
    owner.ready = start(owner).catch((error: unknown) => {
      setStatus(owner, { state: "error", error: message(error) });
    });
    return owner.ready;
  }

  return { socialGraph$, socialGraphStatus$, ensureSocialGraph };
}

const service = createSocialGraphService({
  // No eventStore: hundreds of kind-3 lists stay out of the shared store; the graph keeps its own snapshot.
  // No hints: never dial relays named in strangers' contact lists.
  loader: createSocialGraphLoader(pool, { extraRelays: LOOKUP_RELAYS, hints: false }),
  indexedDB: () => globalThis.indexedDB,
  outboxes: async (pubkey) => (await castUser(pubkey, eventStore).outboxes$.$first(OUTBOX_TIMEOUT_MS, [])) ?? [],
  muteList$: (pubkey) => eventStore.replaceable(MUTE_LIST_KIND, pubkey),
  activePubkey$: accounts.active$.pipe(map((account) => account?.pubkey)),
  now: () => Date.now(),
});

/** The viewer's immutable network view; a new object with a higher `version` after every recalculation. */
export const socialGraph$ = service.socialGraph$;
export const socialGraphStatus$ = service.socialGraphStatus$;
export const ensureSocialGraph = service.ensureSocialGraph;
