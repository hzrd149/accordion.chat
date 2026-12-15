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
 */
import type { InviteBundle } from "@applesauce/concord";
import { STOCK_RELAYS } from "@applesauce/concord/helpers";
import type { EventStore } from "applesauce-core";
import type { Filter, NostrEvent } from "applesauce-core/helpers";
import { normalizeRelayUrl } from "applesauce-core/helpers/relays";
import { castUser } from "applesauce-common/casts";
import { createTimelineLoader, type TimelineStatus, type TimelineWindow } from "applesauce-loaders/loaders";
import type { TimelessFilter } from "applesauce-loaders";
import {
  auditTime, BehaviorSubject, bufferTime, catchError, combineLatest, defer, distinctUntilChanged, EMPTY, filter, from,
  map, mergeMap, Observable, of, ReplaySubject, share, startWith, Subscription, switchMap, timeout, timer,
} from "rxjs";
import {
  chunk, DISCOVER_LISTING_KIND, foldListings, listingKey, listingStanding, pickListings, type DiscoverListing,
} from "../helpers/discover";
import { accounts, cacheRequest, eventStore, pool } from "../nostr";
import { concordClient$ } from "./concord";
import type { BundleState } from "./invite-bundles";
import { resolveBundle } from "./invite-bundles";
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
  /** Newest listing first. */
  cards: DiscoverCard[];
  /** Listings in scope whose bundles are still resolving (skeleton cards). */
  pending: number;
  /** The visible window is still loading from some relay. */
  loading: boolean;
  /** The window has reached its oldest bound and is loaded; `loadOlder()` does nothing more. */
  exhausted: boolean;
  /** Network scope only: the viewer's social graph is still restoring or crawling. */
  graphLoading: boolean;
}

export interface DiscoverFeed {
  scope: DiscoverScope;
  /** Ref-counted; replays the latest state. */
  state$: Observable<DiscoverFeedState>;
  cards$: Observable<DiscoverCard[]>;
  loading$: Observable<boolean>;
  exhausted$: Observable<boolean>;
  graphLoading$: Observable<boolean>;
  /** Doubles the listing window back in time, up to {@link MAX_SPAN}; called while loading, it waits for the window to settle. */
  loadOlder(): void;
}

export const EMPTY_DISCOVER_STATE: DiscoverFeedState = Object.freeze({
  cards: [], pending: 0, loading: true, exhausted: false, graphLoading: false,
}) as DiscoverFeedState;

const DAY = 24 * 60 * 60;
/** The first window: the last 30 days. */
export const INITIAL_SPAN = 30 * DAY;
/** The oldest the window reaches: 3 years. */
export const MAX_SPAN = 3 * 365 * DAY;
/** Events per filter per relay request. */
export const PAGE_LIMIT = 100;
/** Network mode: authors per close-network filter. */
export const AUTHORS_PER_FILTER = 300;
/** Listing ids per deletion filter. */
export const IDS_PER_DELETION_FILTER = 100;
const DELETION_KIND = 5;
const DELETION_TIMEOUT_MS = 10_000;

export interface DiscoverDeps {
  pool: { request: (relays: string[], filters: Filter[]) => Observable<NostrEvent> };
  eventStore: EventStore;
  /** The public-event cache (nostr-idb). */
  cache?: (filters: Filter[]) => Promise<NostrEvent[]>;
  activePubkey$: Observable<string | undefined>;
  /** The relays listings are read from; must emit synchronously. */
  relays$: (pubkey: string | undefined) => Observable<string[]>;
  socialGraph$: Observable<SocialGraphView | undefined>;
  socialGraphStatus$: Observable<Pick<SocialGraphServiceStatus, "state">>;
  ensureSocialGraph: (pubkey: string) => Promise<void>;
  resolveBundle: (link: string) => Observable<BundleState>;
  /** Community ids the viewer has joined. */
  joined$: Observable<ReadonlySet<string>>;
  /** Unix seconds. */
  now: () => number;
  /** Coalesces store and resolver updates, and batches deletion lookups. Default 100 ms. */
  batchMs?: number;
  /** How long a feed outlives its last subscriber. Default 30 s; 0 stops at once. */
  keepAliveMs?: number;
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

/** Whether every active source has settled (covered, or failed) on the whole of `window`. */
export function windowSettled(window: TimelineWindow, statuses: readonly TimelineStatus[]): boolean {
  const active = statuses.filter((status) => status.state !== "removed");
  return active.length > 0 && active.every((status) =>
    status.state !== "loading" && status.window.since <= window.since && status.window.until >= window.until);
}

interface Session {
  loadOlder(): void;
}

export function createDiscoverService(deps: DiscoverDeps) {
  const batchMs = deps.batchMs ?? 100;
  const keepAliveMs = deps.keepAliveMs ?? 30_000;
  const feeds = new Map<DiscoverScope, DiscoverFeed>();

  function session(scope: DiscoverScope, viewer: string | undefined, attach: (s: Session | undefined) => void) {
    return new Observable<DiscoverFeedState>((subscriber) => {
      const subs = new Subscription();
      const network = scope === "network";
      if (network && viewer) void deps.ensureSocialGraph(viewer).catch((error: unknown) => console.warn("Could not load the social graph", error));

      // The visible window. `loadOlder` doubles its span and moves its top to now.
      let until = deps.now();
      const span$ = new BehaviorSubject(INITIAL_SPAN);
      const window$ = span$.pipe(map((span): TimelineWindow => ({ since: Math.max(0, until - span), until })));
      let window: TimelineWindow = { since: Math.max(0, until - INITIAL_SPAN), until };
      subs.add(window$.subscribe((next) => (window = next)));

      const view$ = network
        ? deps.socialGraph$.pipe(map((view) => (viewer && view?.root === viewer ? view : undefined)))
        : of(undefined);
      const graphLoading$ = network && viewer
        ? combineLatest([view$, deps.socialGraphStatus$]).pipe(
          map(([view, status]) => status.state === "restoring" || status.state === "loading" || (status.state === "idle" && !view)),
          distinctUntilChanged(),
        )
        : of(false);

      let relays: string[] = [];
      const relays$ = deps.relays$(viewer).pipe(
        distinctUntilChanged<string[]>(sameList),
        share({ connector: () => new ReplaySubject<string[]>(1) }),
      );
      subs.add(relays$.subscribe((next) => (relays = next)));

      const filters$ = network
        ? (viewer
          ? view$.pipe(map((view) => closeAuthors(view, viewer)), distinctUntilChanged<string[]>(sameList), map(listingFilters))
          : of([] as TimelessFilter[]))
        : of(listingFilters(undefined));

      const loader = createTimelineLoader(deps.pool, relays$, filters$, {
        limit: PAGE_LIMIT,
        // Load only the visible window: a spam flood must not pull pages nobody asked for.
        prefetch: 0,
        cache: deps.cache,
        eventStore: deps.eventStore,
      });

      // Fetch each new listing's deletions (relays and cache) into the store, whose delete manager drops it.
      const checked = new Set<string>();
      const fetchDeletions = (listings: NostrEvent[]) => {
        const filters = deletionFilters(listings);
        const fromRelays = defer(() => deps.pool.request(relays, filters)).pipe(
          timeout({ each: DELETION_TIMEOUT_MS }),
          catchError(() => EMPTY),
        );
        const fromCache = deps.cache
          ? defer(() => from(deps.cache!(filters))).pipe(mergeMap((events) => from(events)), catchError(() => EMPTY))
          : EMPTY;
        return from([fromCache, fromRelays]).pipe(mergeMap((source) => source));
      };
      subs.add(loader(window$).pipe(
        filter((event) => event.kind === DISCOVER_LISTING_KIND && !checked.has(event.id)),
        bufferTime(batchMs),
        filter((batch) => batch.length > 0),
        mergeMap((batch) => {
          for (const event of batch) checked.add(event.id);
          return fetchDeletions(batch);
        }, 2),
      ).subscribe({
        next: (event) => {
          if (event.kind === DELETION_KIND) deps.eventStore.add(event);
        },
        error: (error: unknown) => console.warn("Discover feed failed", error),
      }));

      // Network scope without an account has nothing to load.
      const progress$ = network && !viewer ? of({ loading: false, exhausted: true }) : combineLatest([loader.status$, span$]).pipe(
        map(([statuses, span]) => {
          const settled = windowSettled(window, statuses);
          return { loading: !settled, exhausted: settled && span >= MAX_SPAN };
        }),
        distinctUntilChanged((a, b) => a.loading === b.loading && a.exhausted === b.exhausted),
      );
      // Reported as late as the store's listings, so a covered window never shows before its listings.
      const reported$ = progress$.pipe(auditTime(batchMs));
      // A loadOlder() during loading waits for the window to settle, since a scroll
      // sentinel that stays in view never asks twice.
      let settled = false;
      let olderWanted = false;
      const expand = () => {
        olderWanted = false;
        const span = span$.value;
        if (span >= MAX_SPAN) return;
        until = Math.max(until, deps.now());
        span$.next(Math.min(span * 2, MAX_SPAN));
      };
      subs.add(progress$.subscribe(({ loading }) => {
        settled = !loading;
        if (settled && olderWanted) queueMicrotask(() => {
          if (!subs.closed && settled && olderWanted) expand();
        });
      }));

      // Standing listings in scope, from everything the store holds.
      const listings$ = combineLatest([
        (deps.eventStore.timeline({ kinds: [DISCOVER_LISTING_KIND] }) as Observable<NostrEvent[]>).pipe(auditTime(batchMs), startWith([] as NostrEvent[])),
        view$,
        window$,
      ]).pipe(map(([events, view, { since }]): DiscoverListing[] => {
        // Relays page past the window's floor; show only listings inside it, so paging stays in order.
        const standing = foldListings(events).filter((l) => l.event.created_at >= since);
        if (!network) return standing;
        if (!viewer) return [];
        // While no graph is loaded, only the viewer's own listings are in scope.
        return standing.filter((l) => (view ? isInNetwork(view, l.event.pubkey) : l.event.pubkey === viewer));
      }));

      // Bundle state per link, resolved once per link for the session.
      const bundles = new Map<string, BundleState>();
      const bundlesChanged$ = new BehaviorSubject<void>(undefined);
      const resolve = (link: string) => {
        if (bundles.has(link)) return;
        bundles.set(link, { status: "loading" });
        subs.add(deps.resolveBundle(link).subscribe({
          next: (state) => {
            bundles.set(link, state);
            bundlesChanged$.next();
          },
          error: () => {
            bundles.set(link, { status: "invalid" });
            bundlesChanged$.next();
          },
        }));
      };
      const resolving$ = listings$.pipe(map((listings) => {
        for (const listing of listings) resolve(listing.link);
        return listings;
      }));

      const standingOf = (listing: DiscoverListing) => {
        const state = bundles.get(listing.link);
        if (!state || state.status === "loading") return undefined;
        if (state.status !== "ready" || state.expired) return null;
        return listingStanding(state.bundle, listing.event.pubkey);
      };

      subs.add(combineLatest([
        resolving$,
        bundlesChanged$.pipe(auditTime(batchMs), startWith(undefined)),
        deps.joined$.pipe(startWith(new Set<string>() as ReadonlySet<string>)),
        reported$,
        graphLoading$,
      ]).pipe(map(([listings, , joined, progress, graphLoading]): DiscoverFeedState => {
        const picked = pickListings(listings, standingOf);
        const cards: DiscoverCard[] = [];
        let pending = 0;
        for (const listing of picked) {
          const state = bundles.get(listing.link);
          if (state?.status !== "ready") {
            pending++;
            continue;
          }
          const cid = state.bundle.community_id;
          cards.push({
            key: listingKey(listing), cid, link: listing.link, bundle: state.bundle, sharer: listing.event.pubkey,
            listedAt: listing.event.created_at, linkSigner: listing.linkSigner, joined: joined.has(cid),
          });
        }
        cards.sort((a, b) => b.listedAt - a.listedAt || a.key.localeCompare(b.key));
        return { cards, pending, loading: progress.loading, exhausted: progress.exhausted, graphLoading };
      }), startWith<DiscoverFeedState>({ ...EMPTY_DISCOVER_STATE, graphLoading: network && !!viewer })).subscribe(subscriber));

      const handle: Session = {
        loadOlder: () => {
          if (subs.closed || span$.value >= MAX_SPAN) return;
          if (settled) expand();
          else olderWanted = true;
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
    const state$ = deps.activePubkey$.pipe(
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
    const pick = <K extends keyof DiscoverFeedState>(key: K) =>
      state$.pipe(map((state) => state[key]), distinctUntilChanged());
    const feed: DiscoverFeed = {
      scope,
      state$,
      cards$: pick("cards"),
      loading$: pick("loading"),
      exhausted$: pick("exhausted"),
      graphLoading$: pick("graphLoading"),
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
  // The resolver's 3-minute cache; `fresh` is for the Join modal only.
  resolveBundle: (link) => resolveBundle(link),
  joined$: concordClient$.pipe(switchMap((client) => client
    ? client.communities$.pipe(map((list) => new Set(list.map((state) => state.material.community_id)) as ReadonlySet<string>))
    : of(new Set<string>() as ReadonlySet<string>))),
  now: () => Math.floor(Date.now() / 1000),
});

/** The shared, ref-counted Discover feed for a scope. */
export const createDiscoverFeed = service.createDiscoverFeed;
