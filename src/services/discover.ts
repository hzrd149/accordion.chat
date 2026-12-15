/**
 * Community Discover feed: Armada-compatible kind-3314 listings, read from
 * the stock relays plus the viewer's own NIP-65 relays, folded with their
 * authors' own NIP-09 deletions, scoped to the viewer's network (follows +
 * 1 hop) or to everyone, resolved to invite bundles, authorised and reduced to
 * one card per community.
 *
 * One feed per scope, shared and ref-counted: the first subscriber starts it,
 * the last one stops it after a short grace. An account change restarts it.
 *
 * Listings and deletions go through the shared EventStore, whose delete
 * manager honours only an author's own deletions, and from there into the
 * nostr-idb public-event cache. Concord registers nothing for top-level kind
 * 3314 (its Timeout 3314 lives only inside guestbook wraps), so they never
 * reach Concord code. Bundles and anything derived from them stay in memory.
 *
 * Bounds (a flood of spam listings must stay cheap):
 * - Each source (relay or cache) pages at most {@link MAX_PAGES_PER_WINDOW}
 *   pages per filter each time the window grows. A source that still has full
 *   pages left raises the window's floor to just above the oldest listing it
 *   returned, so everything shown is complete from every source, in order.
 * - Bundles resolve only for the first {@link DISPLAY_STEP} in-scope listings
 *   (newest first). `loadOlder()` is the one paging call: it first reveals the
 *   next {@link DISPLAY_STEP} listings already loaded, and only once none are
 *   hidden does it widen the window (which also reveals the next step). After a
 *   widening that adds no in-scope listings it keeps widening on its own until
 *   `exhausted`, so a scroll sentinel that stays visible never stalls.
 * - Each listing event is parsed once (memoised by id), and unchanged cards,
 *   the cards array and the state object keep their identity across emissions.
 *
 * Recovery: `missing`/`invalid` bundles are resolved again after a backoff
 * (1 min, then every 5 min) while still shown; a deletion lookup that fails
 * is retried later and only a completed relay lookup marks listings checked;
 * expiry is judged against the current time on every emission. A source that
 * failed on a window keeps that window settled while it retries, so `loading`
 * and `exhausted` do not flicker on a dead relay.
 *
 * New listings: the window's top moves to now when a subscriber arrives at
 * least a minute after the last move (a revisit within the keep-alive grace),
 * and on every widening. There is no live subscription.
 *
 * Network scope: `graphLoading` stays true until `ensureSocialGraph` for this
 * viewer has settled, so a previous account's status is never reported;
 * `graphError` carries the social graph's failure (only the viewer's own
 * listings show meanwhile).
 */
import type { InviteBundle } from "@applesauce/concord";
import { isInviteBundleExpired, STOCK_RELAYS } from "@applesauce/concord/helpers";
import type { EventStore } from "applesauce-core";
import { matchFilter, type Filter, type NostrEvent } from "applesauce-core/helpers";
import { normalizeRelayUrl } from "applesauce-core/helpers/relays";
import { castUser } from "applesauce-common/casts";
import { createTimelineLoader, type TimelineStatus, type TimelineWindow } from "applesauce-loaders/loaders";
import type { TimelessFilter } from "applesauce-loaders";
import {
  auditTime, BehaviorSubject, bufferTime, catchError, combineLatest, defer, distinctUntilChanged, EMPTY, filter, from,
  map, merge, mergeMap, Observable, of, ReplaySubject, share, shareReplay, startWith, Subject, Subscription, switchMap,
  tap, timeout, timer,
} from "rxjs";
import {
  chunk, DISCOVER_LISTING_KIND, listingFromEvent, listingKey, listingStanding, pickListings, type DiscoverListing,
} from "../helpers/discover";
import { accounts, cacheRequest, eventStore, pool } from "../nostr";
import { concordClient$ } from "./concord";
import type { BundleState } from "./invite-bundles";
import { CARD_HINT_LIMIT, resolveBundle } from "./invite-bundles";
import type { SocialGraphServiceStatus, SocialGraphView } from "./social-graph";
import { ensureSocialGraph, isInNetwork, socialGraph$, socialGraphStatus$ } from "./social-graph";

export type DiscoverScope = "network" | "global";

/** One resolved, authorised listing: the single card shown for its community. */
export interface DiscoverCard {
  /** {@link listingKey}: `linkSigner:sharer`. Use it for React keys and per-card records. */
  key: string;
  /** The bundle's `community_id`. */
  cid: string;
  /** The listed invite link. Never render it as a link to its own host; open it through the local Join flow. */
  link: string;
  bundle: InviteBundle;
  /** The listing's author: the community's owner or the link's creator. */
  sharer: string;
  /** The listing's `created_at` (Unix seconds). */
  listedAt: number;
  linkSigner: string;
  /** Whether the viewer has joined this community. */
  joined: boolean;
}

export interface DiscoverFeedState {
  /** Newest listing first. Unchanged cards (and an unchanged array) keep their identity. */
  cards: DiscoverCard[];
  /** Shown listings in scope whose bundles are still resolving (skeleton cards). */
  pending: number;
  /** The visible window is still loading from some relay. */
  loading: boolean;
  /** Everything loadable is loaded and shown; `loadOlder()` does nothing more. */
  exhausted: boolean;
  /** Network scope only: the viewer's social graph is still restoring or crawling. */
  graphLoading: boolean;
  /** Network scope only: why the viewer's social graph is unavailable, else null. Only own listings show then. */
  graphError: string | null;
}

export interface DiscoverFeed {
  scope: DiscoverScope;
  /** Ref-counted; replays the latest state; emits only when something changed. */
  state$: Observable<DiscoverFeedState>;
  cards$: Observable<DiscoverCard[]>;
  loading$: Observable<boolean>;
  exhausted$: Observable<boolean>;
  graphLoading$: Observable<boolean>;
  graphError$: Observable<string | null>;
  /**
   * The one paging call (for a scroll sentinel): reveals the next {@link DISPLAY_STEP}
   * loaded listings, or, when none are hidden, widens the window back in time
   * (doubling, up to {@link MAX_SPAN}) and keeps widening while that adds nothing.
   * Called while loading, it waits for the window to settle.
   */
  loadOlder(): void;
}

export const EMPTY_DISCOVER_STATE: DiscoverFeedState = Object.freeze({
  cards: [], pending: 0, loading: true, exhausted: false, graphLoading: false, graphError: null,
}) as DiscoverFeedState;

const DAY = 24 * 60 * 60;
/** The first window: the last 30 days. */
export const INITIAL_SPAN = 30 * DAY;
/** The oldest the window reaches: 3 years. */
export const MAX_SPAN = 3 * 365 * DAY;
/** Events per filter per relay request. */
export const PAGE_LIMIT = 100;
/** Pages each source loads per filter each time the window grows; a source with more raises the floor. */
export const MAX_PAGES_PER_WINDOW = 5;
/** In-scope listings whose bundles resolve (and show) at first, and per `loadOlder()`. */
export const DISPLAY_STEP = 48;
/** Network mode: authors per close-network filter. */
export const AUTHORS_PER_FILTER = 300;
/** Listing ids per deletion filter. */
export const IDS_PER_DELETION_FILTER = 100;
/** A subscriber arriving this long (seconds) after the window's top last moved moves it to now. */
export const HEAD_REFRESH_S = 60;
/** How long each scope's feed outlives its last subscriber by default (ms). */
export const DEFAULT_KEEP_ALIVE_MS: Readonly<Record<DiscoverScope, number>> = { network: 30_000, global: 0 };
const DELETION_KIND = 5;
const DELETION_TIMEOUT_MS = 10_000;
const BUNDLE_RETRY_MS = [60_000, 300_000];
const DELETION_RETRY_MS = [30_000, 120_000, 300_000];

export interface DiscoverDeps {
  pool: { request: (relays: string[], filters: Filter[]) => Observable<NostrEvent> };
  eventStore: EventStore;
  /** The public-event cache (nostr-idb). */
  cache?: (filters: Filter[]) => Promise<NostrEvent[]>;
  activePubkey$: Observable<string | undefined>;
  /** The relays listings are read from; must emit synchronously. */
  relays$: (pubkey: string | undefined) => Observable<string[]>;
  socialGraph$: Observable<SocialGraphView | undefined>;
  socialGraphStatus$: Observable<Pick<SocialGraphServiceStatus, "state" | "error">>;
  ensureSocialGraph: (pubkey: string) => Promise<void>;
  resolveBundle: (link: string) => Observable<BundleState>;
  /** Community ids the viewer has joined. */
  joined$: Observable<ReadonlySet<string>>;
  /** Unix seconds. */
  now: () => number;
  /** Coalesces store and resolver updates, and batches deletion lookups. Default 100 ms. */
  batchMs?: number;
  /**
   * How long a feed outlives its last subscriber, for every scope or per scope; 0 stops at once.
   * Default 30 s for Network and 0 for Global, which resolves strangers' bundles and so must not linger.
   */
  keepAliveMs?: number | Partial<Record<DiscoverScope, number>>;
  /** Delays before resolving a `missing`/`invalid` bundle again; the last repeats. Default 1 min, 5 min. */
  bundleRetryMs?: readonly number[];
  /** Delays before retrying a failed deletion lookup; the last repeats. Default 30 s, 2 min, 5 min. */
  deletionRetryMs?: readonly number[];
  /** The timeline loader's first retry delay for a failed relay (ms). Default 5 s. */
  relayRetryMs?: number;
  /** How long a relay may stay silent before its request fails (ms). Default 10 s. */
  relayTimeoutMs?: number;
}

/** A relay list normalised and deduplicated; unparseable URLs are dropped. */
export function relaySet(...lists: readonly (readonly string[])[]): string[] {
  const out = new Set<string>();
  for (const list of lists) {
    for (const relay of list) {
      try {
        out.add(normalizeRelayUrl(relay));
      } catch {
        // Not a relay URL.
      }
    }
  }
  return [...out].sort();
}

const sameList = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((v, i) => v === b[i]);
const contains = (outer: TimelineWindow, inner: TimelineWindow) => outer.since <= inner.since && outer.until >= inner.until;

/** The viewer and everyone they follow directly, unmuted, sorted: the authors whose listings must never be buried. */
export function closeAuthors(view: SocialGraphView | undefined, viewer: string): string[] {
  const authors = new Set<string>([viewer]);
  if (view?.root === viewer) {
    for (const pubkey of view.network) {
      if (!view.muted.has(pubkey) && view.graph.getFollowDistance(pubkey) <= 1) authors.add(pubkey);
    }
  }
  return [...authors].sort();
}

/** The listing filters: kind-only, plus author-chunked filters for the close network. */
export function listingFilters(closeNetwork: readonly string[] | undefined): TimelessFilter[] {
  const filters: TimelessFilter[] = [{ kinds: [DISCOVER_LISTING_KIND] }];
  for (const authors of chunk(closeNetwork ?? [], AUTHORS_PER_FILTER)) filters.push({ kinds: [DISCOVER_LISTING_KIND], authors });
  return filters;
}

/**
 * NIP-09 deletion lookups for listings: by `#e` chunk, limited to the listings'
 * own authors. Not `#k`-restricted, so deletions from clients that omit the `k`
 * tag still count; the store applies only deletions signed by the listing's author.
 */
export function deletionFilters(listings: readonly Pick<NostrEvent, "id" | "pubkey">[]): Filter[] {
  return chunk(listings, IDS_PER_DELETION_FILTER).map((part) => ({
    kinds: [DELETION_KIND],
    "#e": part.map((l) => l.id),
    authors: [...new Set(part.map((l) => l.pubkey))].sort(),
  }));
}

/** Identifies one source's filter across status reports. */
export const statusKey = (status: Pick<TimelineStatus, "source" | "filter">) => `${status.source} ${JSON.stringify(status.filter)}`;

/**
 * Whether every active source has settled (covered, or failed) on the whole of
 * `window`. A source still `loading` counts as settled when `failed` records a
 * request failure (by {@link statusKey}) on a window containing this one: its
 * backoff retries must not unsettle a window it already failed on.
 */
export function windowSettled(
  window: TimelineWindow,
  statuses: readonly TimelineStatus[],
  failed?: ReadonlyMap<string, TimelineWindow>,
): boolean {
  const active = statuses.filter((status) => status.state !== "removed");
  return active.length > 0 && active.every((status) => {
    if (status.state === "loading") {
      const failedOn = failed?.get(statusKey(status));
      return !!failedOn && contains(failedOn, window);
    }
    return contains(status.window, window);
  });
}

/** The filter without its paging bounds: one source's page counter key. */
function pagingKey({ since: _since, until: _until, limit: _limit, ...rest }: Filter) {
  return JSON.stringify(rest);
}

interface Session {
  loadOlder(): void;
  refreshHead(): void;
}

interface Progress {
  window: TimelineWindow;
  settled: boolean;
  /** Settled at the oldest bound, with no floor raised by the page cap. */
  windowExhausted: boolean;
}

interface GraphState {
  loading: boolean;
  error: string | null;
}

interface BundleEntry {
  state: BundleState;
  attempt: number;
  sub?: Subscription;
  timer?: ReturnType<typeof setTimeout>;
}

const sameCard = (a: DiscoverCard, b: DiscoverCard) => a.key === b.key && a.cid === b.cid && a.link === b.link &&
  a.bundle === b.bundle && a.sharer === b.sharer && a.listedAt === b.listedAt && a.linkSigner === b.linkSigner &&
  a.joined === b.joined;
const sameArray = <T>(a: readonly T[], b: readonly T[]) => a.length === b.length && a.every((v, i) => v === b[i]);
const sameState = (a: DiscoverFeedState, b: DiscoverFeedState) => a.cards === b.cards && a.pending === b.pending &&
  a.loading === b.loading && a.exhausted === b.exhausted && a.graphLoading === b.graphLoading && a.graphError === b.graphError;

type Parsed = Pick<DiscoverListing, "link" | "linkSigner"> | null;

export function createDiscoverService(deps: DiscoverDeps) {
  const batchMs = deps.batchMs ?? 100;
  const keepAlive = (scope: DiscoverScope) => {
    const option = deps.keepAliveMs;
    if (typeof option === "number") return option;
    return option?.[scope] ?? DEFAULT_KEEP_ALIVE_MS[scope];
  };
  const bundleRetryMs = deps.bundleRetryMs ?? BUNDLE_RETRY_MS;
  const deletionRetryMs = deps.deletionRetryMs ?? DELETION_RETRY_MS;
  const feeds = new Map<DiscoverScope, DiscoverFeed>();

  function session(scope: DiscoverScope, viewer: string | undefined, attach: (s: Session | undefined) => void) {
    return new Observable<DiscoverFeedState>((subscriber) => {
      const subs = new Subscription();
      const timers = new Set<ReturnType<typeof setTimeout>>();
      const later = (fn: () => void, ms: number) => {
        const handle = setTimeout(() => {
          timers.delete(handle);
          if (!subs.closed) fn();
        }, ms);
        timers.add(handle);
      };
      subs.add(() => timers.forEach(clearTimeout));
      const network = scope === "network";

      // Whether ensureSocialGraph has settled for this viewer: until then the status may be another account's.
      const posted$ = new BehaviorSubject(!network || !viewer);
      if (network && viewer) {
        void deps.ensureSocialGraph(viewer)
          .catch((error: unknown) => console.warn("Could not load the social graph", error))
          .finally(() => {
            if (!subs.closed) posted$.next(true);
          });
      }

      // The visible window [since, until]. `span` is its nominal depth; the page cap may raise
      // `since` above `until - span` (`floored`) until the next widening.
      let until = deps.now();
      let span = INITIAL_SPAN;
      let since = Math.max(0, until - span);
      let floored = false;
      const window$ = new BehaviorSubject<TimelineWindow>({ since, until });
      const setWindow = () => window$.next({ since, until });

      // Pages per source and filter since the window last grew.
      let step = 0;
      const pages = new Map<string, number>();
      const newStep = () => {
        step++;
        pages.clear();
      };
      const raiseFloor = (floor: number) => {
        if (floor <= since || floor > until) return;
        since = floor;
        floored = true;
        setWindow();
      };
      /** Counts a request's bottom pages (no `since`: paging down) and raises the floor at the cap. */
      const trackPage = (source: string, filters: Filter[]) => {
        const requestStep = step;
        const tracked = filters.filter((f) => f.since === undefined).map((f) => {
          const key = `${source} ${pagingKey(f)}`;
          const page = (pages.get(key) ?? 0) + 1;
          pages.set(key, page);
          return { f, capped: page >= MAX_PAGES_PER_WINDOW, count: 0, oldest: Infinity };
        }).filter((t) => t.capped);
        return {
          event: (event: NostrEvent) => {
            for (const t of tracked) {
              if (!matchFilter(t.f, event)) continue;
              t.count++;
              t.oldest = Math.min(t.oldest, event.created_at);
            }
          },
          // Synchronous, before the loader commits the page, so it never asks for the next one.
          done: () => {
            if (requestStep !== step) return;
            for (const t of tracked) if (t.count >= (t.f.limit ?? PAGE_LIMIT)) raiseFloor(t.oldest + 1);
          },
        };
      };
      const cappedPool = {
        request: (relays: string[], filters: Filter[]) => defer(() => {
          const page = trackPage(relays.join(" "), filters);
          return deps.pool.request(relays, filters).pipe(tap({ next: page.event, complete: page.done }));
        }),
      };
      const cappedCache = deps.cache && (async (filters: Filter[]) => {
        const page = trackPage("cache", filters);
        const events = await deps.cache!(filters);
        events.forEach(page.event);
        page.done();
        return events;
      });

      const view$ = (network
        ? deps.socialGraph$.pipe(map((view) => (viewer && view?.root === viewer ? view : undefined)), distinctUntilChanged())
        : of(undefined)
      ).pipe(shareReplay({ bufferSize: 1, refCount: true }));
      const graph$: Observable<GraphState> = network && viewer
        ? combineLatest([view$, deps.socialGraphStatus$, posted$]).pipe(
          map(([view, status, posted]): GraphState => posted
            ? {
              loading: status.state === "restoring" || status.state === "loading" || (status.state === "idle" && !view),
              error: status.state === "error" ? (status.error ?? "Social graph unavailable") : null,
            }
            : { loading: true, error: null }),
          distinctUntilChanged((a, b) => a.loading === b.loading && a.error === b.error),
        )
        : of({ loading: false, error: null });

      let relays: string[] = [];
      const relays$ = deps.relays$(viewer).pipe(
        distinctUntilChanged<string[]>(sameList),
        share({ connector: () => new ReplaySubject<string[]>(1) }),
      );
      subs.add(relays$.subscribe((next) => (relays = next)));

      // Shared: the loader reads it for relays and for the cache, so closeAuthors runs once per graph version.
      const filters$ = (network
        ? (viewer
          ? view$.pipe(map((view) => closeAuthors(view, viewer)), distinctUntilChanged<string[]>(sameList), map(listingFilters))
          : of([] as TimelessFilter[]))
        : of(listingFilters(undefined))
      ).pipe(shareReplay({ bufferSize: 1, refCount: true }));

      const loader = createTimelineLoader(cappedPool, relays$, filters$, {
        limit: PAGE_LIMIT,
        // Load only the visible window: a spam flood must not pull pages nobody asked for.
        prefetch: 0,
        cache: cappedCache,
        eventStore: deps.eventStore,
        retryDelay: deps.relayRetryMs,
        responseTimeout: deps.relayTimeoutMs,
      });

      // Deletion lookups (relays and cache) for each listing; the store's delete manager drops deleted ones.
      // Only a completed relay lookup marks its listings checked; a failed one is queued again later.
      const deletionChecked = new Set<string>();
      const deletionQueued = new Set<string>();
      const deletionAttempts = new Map<string, number>();
      const deletionQueue$ = new Subject<NostrEvent>();
      const queueDeletion = (event: NostrEvent) => {
        if (deletionChecked.has(event.id) || deletionQueued.has(event.id)) return;
        deletionQueued.add(event.id);
        deletionQueue$.next(event);
      };
      const addDeletion = (event: NostrEvent) => {
        if (event.kind === DELETION_KIND) deps.eventStore.add(event);
      };
      const lookupDeletions = (batch: NostrEvent[]) => {
        const filters = deletionFilters(batch);
        const fromCache = deps.cache
          ? defer(() => from(deps.cache!(filters))).pipe(mergeMap((events) => from(events)), catchError(() => EMPTY))
          : EMPTY;
        const fromRelays = defer(() => deps.pool.request(relays, filters)).pipe(
          timeout({ each: DELETION_TIMEOUT_MS }),
          tap({
            complete: () => batch.forEach((event) => {
              deletionQueued.delete(event.id);
              deletionChecked.add(event.id);
            }),
          }),
          catchError(() => {
            const attempt = Math.max(...batch.map((event) => deletionAttempts.get(event.id) ?? 0));
            for (const event of batch) {
              deletionQueued.delete(event.id);
              deletionAttempts.set(event.id, attempt + 1);
            }
            if (deletionRetryMs.length > 0) {
              later(() => batch.forEach(queueDeletion), deletionRetryMs[Math.min(attempt, deletionRetryMs.length - 1)]);
            }
            return EMPTY;
          }),
        );
        return merge(fromCache, fromRelays);
      };
      subs.add(deletionQueue$.pipe(
        bufferTime(batchMs),
        filter((batch) => batch.length > 0),
        mergeMap(lookupDeletions, 2),
      ).subscribe(addDeletion));
      subs.add(loader(window$).subscribe({
        next: (event) => {
          if (event.kind === DISCOVER_LISTING_KIND) queueDeletion(event);
        },
        error: (error: unknown) => console.warn("Discover feed failed", error),
      }));

      // The loader retries a failed source when its backoff timer fires, but a timer can fire a
      // millisecond before `Date.now()` reaches the retry time; the loader then keeps the failure
      // and never retries until the window changes. While any source has failed, re-send the
      // same window now and then so the loader re-checks its expired failures.
      let nudging = false;
      const nudgeMs = deps.relayRetryMs ?? 5_000;
      subs.add(loader.status$.subscribe((statuses) => {
        if (nudging || !statuses.some((status) => status.state === "incomplete" && status.reason === "request")) return;
        nudging = true;
        later(() => {
          nudging = false;
          setWindow();
        }, nudgeMs);
      }));

      // Sources that failed, with the window they failed on: they keep that window settled while retrying.
      const failed = new Map<string, TimelineWindow>();
      const progress$: Observable<Progress> = network && !viewer
        // Network scope without an account has nothing to load.
        ? window$.pipe(map((window) => ({ window, settled: true, windowExhausted: true })))
        : combineLatest([loader.status$, window$]).pipe(
          map(([statuses, window]): Progress => {
            for (const status of statuses) {
              if (status.state === "incomplete" && status.reason === "request") failed.set(statusKey(status), { ...status.window });
            }
            const settled = windowSettled(window, statuses, failed);
            return { window, settled, windowExhausted: settled && !floored && span >= MAX_SPAN };
          }),
          distinctUntilChanged((a, b) => a.settled === b.settled && a.windowExhausted === b.windowExhausted &&
            a.window.since === b.window.since && a.window.until === b.window.until),
        );
      // Reported as late as the store's listings, so a covered window never shows before its listings.
      const reported$ = progress$.pipe(auditTime(batchMs), shareReplay({ bufferSize: 1, refCount: true }));
      const isCurrent = (window: TimelineWindow) => window.since === since && window.until === until;

      // Standing listings in scope, newest first, from everything the store holds. Each event parses once.
      let parsed = new Map<string, Parsed>();
      const fold = (events: readonly NostrEvent[]): DiscoverListing[] => {
        const next = new Map<string, Parsed>();
        const standing = new Map<string, DiscoverListing>();
        const newestFirst = [...events].sort((a, b) => b.created_at - a.created_at || a.id.localeCompare(b.id));
        for (const event of newestFirst) {
          let entry = parsed.get(event.id);
          if (entry === undefined) {
            const listing = listingFromEvent(event);
            entry = listing && { link: listing.link, linkSigner: listing.linkSigner };
          }
          next.set(event.id, entry);
          if (!entry) continue;
          const key = `${entry.linkSigner}:${event.pubkey}`;
          const held = standing.get(key);
          if (held) held.copies.push(event.id);
          else standing.set(key, { event, link: entry.link, linkSigner: entry.linkSigner, copies: [] });
        }
        parsed = next;
        return [...standing.values()];
      };
      const folded$ = (deps.eventStore.timeline({ kinds: [DISCOVER_LISTING_KIND] }) as Observable<NostrEvent[]>).pipe(
        auditTime(batchMs),
        startWith([] as NostrEvent[]),
        map(fold),
      );
      const inScope$ = combineLatest([folded$, view$, window$]).pipe(
        map(([listings, view, window]): DiscoverListing[] => {
          // Relays page past the window's floor; show only listings inside it, so paging stays in order.
          const inWindow = listings.filter((l) => l.event.created_at >= window.since);
          if (!network) return inWindow;
          if (!viewer) return [];
          // While no graph is loaded, only the viewer's own listings are in scope.
          return inWindow.filter((l) => (view ? isInNetwork(view, l.event.pubkey) : l.event.pubkey === viewer));
        }),
        shareReplay({ bufferSize: 1, refCount: true }),
      );

      // Paging: how many in-scope listings show, and the window's growth.
      let inScopeCount = 0;
      const shown$ = new BehaviorSubject(DISPLAY_STEP);
      let settledNow = false;
      let olderWanted = false;
      let auto: { step: number; baseline: number } | undefined;
      const canWiden = () => floored || span < MAX_SPAN;
      const widen = () => {
        olderWanted = false;
        if (!canWiden()) {
          auto = undefined;
          return;
        }
        span = Math.min(span * 2, MAX_SPAN);
        until = Math.max(until, deps.now());
        since = Math.min(since, Math.max(0, until - span));
        floored = false;
        newStep();
        auto = { step, baseline: inScopeCount };
        if (shown$.value < inScopeCount + DISPLAY_STEP) shown$.next(inScopeCount + DISPLAY_STEP);
        setWindow();
      };
      subs.add(inScope$.subscribe((listings) => (inScopeCount = listings.length)));
      subs.add(progress$.subscribe(({ window, settled }) => {
        settledNow = settled && isCurrent(window);
        if (settledNow && olderWanted) queueMicrotask(() => {
          if (settledNow && olderWanted && !subs.closed) widen();
        });
      }));
      // A widening that added no in-scope listings widens again, until exhausted.
      subs.add(combineLatest([inScope$, reported$]).subscribe(([listings, progress]) => {
        if (!auto || auto.step !== step || !progress.settled || !isCurrent(progress.window)) return;
        if (listings.length > auto.baseline || !canWiden()) {
          auto = undefined;
          return;
        }
        const pending = auto;
        // Let the store's last listings land before judging the widening empty.
        later(() => {
          if (auto === pending && step === pending.step && settledNow && inScopeCount <= pending.baseline) widen();
        }, batchMs);
      }));

      // Bundle state per link; `missing`/`invalid` resolve again after a backoff while still shown.
      const bundles = new Map<string, BundleEntry>();
      let wanted: ReadonlySet<string> = new Set();
      const bundlesChanged$ = new Subject<void>();
      subs.add(() => bundles.forEach((entry) => {
        entry.sub?.unsubscribe();
        if (entry.timer) clearTimeout(entry.timer);
      }));
      const scheduleRetry = (link: string, entry: BundleEntry) => {
        if ((entry.state.status !== "missing" && entry.state.status !== "invalid") || bundleRetryMs.length === 0) return;
        const delay = bundleRetryMs[Math.min(entry.attempt, bundleRetryMs.length - 1)];
        entry.attempt++;
        entry.timer = setTimeout(() => {
          entry.timer = undefined;
          if (subs.closed) return;
          // No longer shown: forget it, so it resolves afresh if it comes back.
          if (!wanted.has(link)) bundles.delete(link);
          else run(link, entry);
        }, delay);
      };
      const run = (link: string, entry: BundleEntry) => {
        entry.sub?.unsubscribe();
        entry.sub = deps.resolveBundle(link).subscribe({
          next: (state) => {
            // A retry keeps showing the last outcome until it has a new one.
            if (state.status === "loading" && entry.state.status !== "loading") return;
            entry.state = state;
            bundlesChanged$.next();
          },
          error: () => {
            entry.state = { status: "invalid" };
            bundlesChanged$.next();
            scheduleRetry(link, entry);
          },
          complete: () => scheduleRetry(link, entry),
        });
      };
      const resolve = (link: string) => {
        if (bundles.has(link)) return;
        const entry: BundleEntry = { state: { status: "loading" }, attempt: 0 };
        bundles.set(link, entry);
        run(link, entry);
      };

      const standingOf = (listing: DiscoverListing) => {
        const state = bundles.get(listing.link)?.state;
        if (!state || state.status === "loading") return undefined;
        if (state.status !== "ready" || state.expired || isInviteBundleExpired(state.bundle, deps.now())) return null;
        return listingStanding(state.bundle, listing.event.pubkey);
      };

      // Card identity survives emissions that do not change it.
      let previousCards = new Map<string, DiscoverCard>();
      let previousList: DiscoverCard[] = [];
      let previousState: DiscoverFeedState | undefined;
      const initial: DiscoverFeedState = { ...EMPTY_DISCOVER_STATE, graphLoading: network && !!viewer };

      subs.add(combineLatest([
        inScope$,
        shown$,
        bundlesChanged$.pipe(auditTime(batchMs), startWith(undefined)),
        deps.joined$.pipe(startWith(new Set<string>() as ReadonlySet<string>)),
        reported$,
        graph$,
      ]).pipe(map(([listings, shown, , joined, progress, graph]): DiscoverFeedState => {
        const visible = listings.slice(0, shown);
        wanted = new Set(visible.map((l) => l.link));
        for (const listing of visible) resolve(listing.link);
        const picked = pickListings(visible, standingOf);
        const cardMap = new Map<string, DiscoverCard>();
        const cards: DiscoverCard[] = [];
        let pending = 0;
        for (const listing of picked) {
          const state = bundles.get(listing.link)?.state;
          if (state?.status !== "ready") {
            pending++;
            continue;
          }
          const key = listingKey(listing);
          const cid = state.bundle.community_id;
          const candidate: DiscoverCard = {
            key, cid, link: listing.link, bundle: state.bundle, sharer: listing.event.pubkey,
            listedAt: listing.event.created_at, linkSigner: listing.linkSigner, joined: joined.has(cid),
          };
          const held = previousCards.get(key);
          const card = held && sameCard(held, candidate) ? held : candidate;
          cardMap.set(key, card);
          cards.push(card);
        }
        cards.sort((a, b) => b.listedAt - a.listedAt || a.key.localeCompare(b.key));
        previousCards = cardMap;
        if (!sameArray(cards, previousList)) previousList = cards;
        const next: DiscoverFeedState = {
          cards: previousList,
          pending,
          loading: !progress.settled,
          exhausted: progress.windowExhausted && listings.length <= shown,
          graphLoading: graph.loading,
          graphError: graph.error,
        };
        if (previousState && sameState(previousState, next)) return previousState;
        previousState = next;
        return next;
      }), startWith(initial), distinctUntilChanged()).subscribe(subscriber));

      const handle: Session = {
        loadOlder: () => {
          if (subs.closed) return;
          if (inScopeCount > shown$.value) {
            shown$.next(shown$.value + DISPLAY_STEP);
            return;
          }
          if (!canWiden()) return;
          if (settledNow) widen();
          else olderWanted = true;
        },
        refreshHead: () => {
          const now = deps.now();
          if (subs.closed || now - until < HEAD_REFRESH_S) return;
          until = now;
          newStep();
          setWindow();
        },
      };
      attach(handle);
      return () => {
        attach(undefined);
        subs.unsubscribe();
      };
    });
  }

  /** The shared feed for `scope`; it runs while something subscribes to its state. */
  function createDiscoverFeed(scope: DiscoverScope): DiscoverFeed {
    const existing = feeds.get(scope);
    if (existing) return existing;
    let current: Session | undefined;
    const keepAliveMs = keepAlive(scope);
    const shared$ = deps.activePubkey$.pipe(
      distinctUntilChanged(),
      switchMap((viewer) => session(scope, viewer, (s) => {
        // A finishing session clears only its own handle.
        if (s || current) current = s;
      })),
      share({
        connector: () => new ReplaySubject<DiscoverFeedState>(1),
        resetOnError: true,
        resetOnComplete: true,
        resetOnRefCountZero: keepAliveMs > 0 ? () => timer(keepAliveMs) : true,
      }),
    );
    // A subscriber arriving while the session lives on (a revisit) pulls in listings newer than its window.
    const state$ = defer(() => {
      current?.refreshHead();
      return shared$;
    });
    const pick = <K extends keyof DiscoverFeedState>(key: K) =>
      state$.pipe(map((state) => state[key]), distinctUntilChanged());
    const feed: DiscoverFeed = {
      scope,
      state$,
      cards$: pick("cards"),
      loading$: pick("loading"),
      exhausted$: pick("exhausted"),
      graphLoading$: pick("graphLoading"),
      graphError$: pick("graphError"),
      loadOlder: () => current?.loadOlder(),
    };
    feeds.set(scope, feed);
    return feed;
  }

  return { createDiscoverFeed };
}

/** Stock relays plus the viewer's own NIP-65 relays (any marker). Own relays are trusted: no `filterRelays`. */
function discoverRelays$(pubkey: string | undefined): Observable<string[]> {
  if (!pubkey) return of(relaySet(STOCK_RELAYS));
  const user = castUser(pubkey, eventStore);
  return combineLatest([
    user.outboxes$.pipe(startWith(undefined)),
    user.inboxes$.pipe(startWith(undefined)),
  ]).pipe(map(([outboxes, inboxes]) => relaySet(STOCK_RELAYS, outboxes ?? [], inboxes ?? [])));
}

const service = createDiscoverService({
  pool,
  eventStore,
  cache: cacheRequest,
  activePubkey$: accounts.active$.pipe(map((account) => account?.pubkey)),
  relays$: discoverRelays$,
  socialGraph$,
  socialGraphStatus$,
  ensureSocialGraph,
  // The resolver's 3-minute cache (`fresh` is for the Join modal only), dialing few of a stranger's relay hints.
  resolveBundle: (link) => resolveBundle(link, { hintLimit: CARD_HINT_LIMIT }),
  joined$: concordClient$.pipe(switchMap((client) => client
    ? client.communities$.pipe(map((list) => new Set(list.map((state) => state.material.community_id)) as ReadonlySet<string>))
    : of(new Set<string>() as ReadonlySet<string>))),
  now: () => Math.floor(Date.now() / 1000),
});

/** The shared, ref-counted Discover feed for a scope. */
export const createDiscoverFeed = service.createDiscoverFeed;
