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
    req.onsuccess = () => resolve(req.result);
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
}

interface Session {
  pubkey: string;
  closed: boolean;
  graph?: SocialGraph;
  db?: Promise<IDBDatabase>;
  updatedAt?: number;
  crawling: boolean;
  subscriptions: Subscription;
  ready: Promise<void>;
  close: () => Promise<void>;
}

export function createSocialGraphService(deps: SocialGraphDeps) {
  const socialGraph$ = new BehaviorSubject<SocialGraph | undefined>(undefined);
  const socialGraphStatus$ = new BehaviorSubject<SocialGraphServiceStatus>({ state: "idle" });
  let session: Session | undefined;
  let watching: Subscription | undefined;

  const setStatus = (owner: Session, status: SocialGraphServiceStatus) => {
    if (owner === session && !owner.closed) socialGraphStatus$.next(status);
  };
  const publish = (owner: Session) => {
    if (owner === session && !owner.closed && owner.graph) socialGraph$.next(owner.graph);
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

  function crawl(owner: Session) {
    if (owner.closed || owner.crawling || !owner.graph) return;
    const graph = owner.graph;
    owner.crawling = true;
    const lease = accountStorageLease(owner.pubkey);
    let progress: SocialGraphStatus | undefined;
    setStatus(owner, { state: "loading", updatedAt: owner.updatedAt });
    const recalc = async () => {
      await recalculate(graph);
      publish(owner);
    };
    const finish = async () => {
      owner.crawling = false;
      if (owner.closed) return;
      // Nothing found means every relay failed or the account has no follow
      // list: keep the previous snapshot and try again on the next visit.
      if (!progress?.found) {
        setStatus(owner, { state: owner.updatedAt ? "ready" : "error", progress, updatedAt: owner.updatedAt,
          error: owner.updatedAt ? undefined : "No follow lists found" });
        return;
      }
      owner.updatedAt = deps.now();
      setStatus(owner, { state: "ready", progress, updatedAt: owner.updatedAt });
      try {
        const bytes = await graph.toBinary(undefined, undefined, NETWORK_MAX_DISTANCE);
        const db = await owner.db;
        lease();
        if (owner.closed || !db) return;
        await lease.track(writeSnapshot(db, { root: owner.pubkey, bytes, updatedAt: owner.updatedAt }));
      } catch (error) {
        if (!owner.closed) console.warn("Could not save the social graph", error);
      }
    };
    void deps.outboxes(owner.pubkey).catch(() => [] as string[]).then((relays) => {
      if (owner.closed) return;
      const { events$, status$ } = deps.loader({ pubkey: owner.pubkey, relays, distance: CRAWL_HOPS });
      // Both in the same tick so they share one load.
      owner.subscriptions.add(status$.subscribe((status) => {
        progress = status;
        setStatus(owner, { state: "loading", progress, updatedAt: owner.updatedAt });
      }));
      owner.subscriptions.add(events$.pipe(
        // Every author the loader returns is inside the crawl, so accept them before their distance is known.
        tap((event) => graph.handleEvent(event, true)),
        auditTime(500),
        map(() => undefined),
        endWith(undefined),
        concatMap(recalc),
      ).subscribe({
        complete: () => void finish(),
        error: (error: unknown) => {
          owner.crawling = false;
          setStatus(owner, { state: owner.updatedAt ? "ready" : "error", progress, updatedAt: owner.updatedAt,
            error: error instanceof Error ? error.message : String(error) });
        },
      }));
    });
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
    // Public mute-list entries exclude authors the viewer muted from Network listings.
    owner.subscriptions.add(deps.muteList$(owner.pubkey).subscribe((event) => {
      if (event && owner.graph?.handleEvent(event, true)) publish(owner);
    }));
    publish(owner);
    if (needsRefresh(owner.updatedAt, deps.now())) crawl(owner);
    else setStatus(owner, { state: "ready", updatedAt: owner.updatedAt });
  }

  /** Start (once per account) restoring and, when stale, crawling the viewer's graph. */
  function ensureSocialGraph(pubkey: string): Promise<void> {
    watching ??= deps.activePubkey$.pipe(distinctUntilChanged()).subscribe((active) => {
      if (session && session.pubkey !== active) void session.close().catch(console.warn);
    });
    if (session?.pubkey === pubkey && !session.closed) {
      const owner = session;
      // A long-lived tab re-crawls once the snapshot ages out.
      return owner.ready.then(() => {
        if (!owner.crawling && needsRefresh(owner.updatedAt, deps.now())) crawl(owner);
      });
    }
    if (session) void session.close().catch(console.warn);
    const owner: Session = {
      pubkey, closed: false, crawling: false, subscriptions: new Subscription(),
      ready: Promise.resolve(), close: () => dispose(owner),
    };
    try {
      owner.close = registerAccountResource(pubkey, () => dispose(owner));
    } catch (error) {
      socialGraphStatus$.next({ state: "error", error: error instanceof Error ? error.message : String(error) });
      return Promise.resolve();
    }
    session = owner;
    owner.ready = start(owner).catch((error: unknown) => {
      setStatus(owner, { state: "error", error: error instanceof Error ? error.message : String(error) });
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

/** The viewer's graph; re-emits the same instance whenever distances or mutes change. */
export const socialGraph$ = service.socialGraph$;
export const socialGraphStatus$ = service.socialGraphStatus$;
export const ensureSocialGraph = service.ensureSocialGraph;
