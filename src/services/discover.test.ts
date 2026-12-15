import { afterEach, describe, expect, it, vi } from "vitest";
import { BehaviorSubject, filter, firstValueFrom, NEVER, Observable, of, Subject, timeout, type Subscription } from "rxjs";
import { EventStore } from "applesauce-core";
import { matchFilter, type Filter, type NostrEvent } from "applesauce-core/helpers";
import type { InviteBundle } from "@applesauce/concord";
import { buildInviteLink, newInviteToken, STOCK_RELAYS } from "@applesauce/concord/helpers";
import { generateSecretKey, getPublicKey, nip19 } from "nostr-tools";

vi.mock("../nostr", () => ({
  pool: {},
  eventStore: { replaceable: () => NEVER },
  accounts: { active$: NEVER },
  cacheRequest: async () => [],
  LOOKUP_RELAYS: [],
}));
vi.mock("./concord", () => ({ concordClient$: NEVER }));
vi.mock("./concord-media", () => ({ retireLegacyImageCache: async () => {} }));
vi.mock("./sqlite/maintenance", () => ({ eraseSqliteEnvelopes: async () => {} }));

const { createDiscoverService, INITIAL_SPAN, MAX_SPAN, AUTHORS_PER_FILTER, closeAuthors, deletionFilters, listingFilters } =
  await import("./discover");
type DiscoverDeps = import("./discover").DiscoverDeps;
type DiscoverFeedState = import("./discover").DiscoverFeedState;
type BundleState = import("./invite-bundles").BundleState;
type SocialGraphView = import("./social-graph").SocialGraphView;

const RELAY = "wss://relay.test/";
const pk = () => getPublicKey(generateSecretKey());
const now = () => Math.floor(Date.now() / 1000);
let counter = 0;
const id = () => (++counter).toString(16).padStart(64, "0");

const ev = (kind: number, pubkey: string, content: string, created_at = now() - 60, tags: string[][] = []): NostrEvent =>
  ({ id: id(), pubkey, kind, content, created_at, tags, sig: "00" });
const listing = (sharer: string, link: string, created_at?: number) => ev(3314, sharer, link, created_at);
const deletion = (author: string, ids: string[]) => ev(5, author, "", now() - 10, [...ids.map((i) => ["e", i]), ["k", "3314"]]);

const bundle = (cid: string, owner: string, extra: Partial<InviteBundle> = {}) =>
  ({ community_id: cid, owner, root_epoch: 1, creator_npub: undefined, ...extra }) as unknown as InviteBundle;
const ready = (b: InviteBundle, expired = false): BundleState => ({ status: "ready", bundle: b, expired });

/** A relay that answers each filter newest first, honouring since/until/limit. */
function fakePool(events: NostrEvent[]) {
  const requests: Filter[][] = [];
  let open = 0;
  return {
    events,
    requests,
    get open() { return open; },
    request: (_relays: string[], filters: Filter[]) => new Observable<NostrEvent>((sub) => {
      requests.push(filters);
      open++;
      const timer = setTimeout(() => {
        const out = new Map<string, NostrEvent>();
        for (const f of filters) {
          const matched = events.filter((e) => matchFilter(f, e)).sort((a, b) => b.created_at - a.created_at);
          for (const e of matched.slice(0, f.limit ?? Infinity)) out.set(e.id, e);
        }
        for (const e of out.values()) sub.next(e);
        sub.complete();
      }, 1);
      return () => { clearTimeout(timer); open--; };
    }),
  };
}

function view(root: string, distances: Record<string, number>, muted: string[] = []): SocialGraphView {
  const map = new Map(Object.entries(distances));
  map.set(root, 0);
  const mutedSet = new Set(muted);
  return {
    root, version: 1, network: new Set(map.keys()), muted: mutedSet, users: map.size,
    graph: {
      getRoot: () => root,
      getFollowDistance: (p: string) => map.get(p) ?? 1000,
      getMutedByUser: () => new Set(mutedSet),
    },
  };
}

interface Setup {
  events?: NostrEvent[];
  bundles?: Record<string, BundleState | Observable<BundleState>>;
  viewer?: string;
  graph?: SocialGraphView;
  graphState?: "idle" | "restoring" | "loading" | "ready" | "error";
}

function setup(opts: Setup = {}) {
  const pool = fakePool(opts.events ?? []);
  const store = new EventStore();
  store.verifyEvent = () => true;
  const active$ = new BehaviorSubject<string | undefined>(opts.viewer ?? pk());
  const graph$ = new BehaviorSubject<SocialGraphView | undefined>(opts.graph);
  const graphStatus$ = new BehaviorSubject<{ state: "idle" | "restoring" | "loading" | "ready" | "error" }>(
    { state: opts.graphState ?? (opts.graph ? "ready" : "loading") });
  const joined$ = new BehaviorSubject<ReadonlySet<string>>(new Set());
  const ensureSocialGraph = vi.fn(async () => {});
  const resolveBundle = vi.fn((link: string) => {
    const state = opts.bundles?.[link];
    if (!state) return of<BundleState[]>({ status: "loading" }, { status: "missing" });
    return state instanceof Observable ? state : of<BundleState[]>({ status: "loading" }, state);
  });
  const deps: DiscoverDeps = {
    pool, eventStore: store, activePubkey$: active$, relays$: () => of([RELAY]),
    socialGraph$: graph$, socialGraphStatus$: graphStatus$, ensureSocialGraph, resolveBundle,
    joined$, now, batchMs: 5, keepAliveMs: 0,
  };
  const service = createDiscoverService(deps);
  return { pool, store, active$, graph$, graphStatus$, joined$, ensureSocialGraph, resolveBundle, service };
}

const subs: Subscription[] = [];
afterEach(() => subs.splice(0).forEach((s) => s.unsubscribe()));

/** Keeps the feed running and resolves once a state matches. */
function until(state$: Observable<DiscoverFeedState>, predicate: (s: DiscoverFeedState) => boolean) {
  subs.push(state$.subscribe());
  return firstValueFrom(state$.pipe(filter(predicate), timeout(3000)));
}
const settled = (s: DiscoverFeedState) => !s.loading && s.pending === 0;
/** The state once the feed has gone quiet. */
async function quiet(state$: Observable<DiscoverFeedState>) {
  await until(state$, settled);
  await new Promise((r) => setTimeout(r, 60));
  return until(state$, settled);
}

describe("Discover feed: global scope", () => {
  it("shows one card per community, the owner's listing beating the link creator's", async () => {
    const owner = pk(), creator = pk(), signer = pk(), signer2 = pk();
    const ownerLink = buildInviteLink("https://armada.buzz", signer, newInviteToken(), STOCK_RELAYS);
    const creatorLink = buildInviteLink("https://armada.buzz", signer2, newInviteToken(), STOCK_RELAYS);
    const cid = "c".repeat(64);
    const { service } = setup({
      events: [listing(owner, ownerLink, now() - 500), listing(creator, creatorLink, now() - 100)],
      bundles: {
        [ownerLink]: ready(bundle(cid, owner)),
        // A newer epoch from the creator must not beat the owner.
        [creatorLink]: ready(bundle(cid, owner, { creator_npub: nip19.npubEncode(creator), root_epoch: 9 })),
      },
    });
    const state = await until(service.createDiscoverFeed("global").state$, (s) => settled(s) && s.cards.length > 0);
    expect(state.cards).toHaveLength(1);
    expect(state.cards[0]).toMatchObject({ cid, sharer: owner, link: ownerLink, linkSigner: signer, key: `${signer}:${owner}`, joined: false });
  });

  it("drops a stranger's repost and unauthorised, expired, revoked, invalid and missing listings", async () => {
    const owner = pk(), stranger = pk();
    const links = Array.from({ length: 5 }, () => buildInviteLink("https://x.example", pk(), newInviteToken(), STOCK_RELAYS));
    const [good, expired, revoked, invalid, missing] = links;
    const { service } = setup({
      events: [
        listing(owner, good, now() - 300),
        listing(stranger, good, now() - 10), // a newer repost by someone else
        listing(owner, expired), listing(owner, revoked), listing(owner, invalid), listing(owner, missing),
        ev(3314, owner, "not a link"),
      ],
      bundles: {
        [good]: ready(bundle("a".repeat(64), owner)),
        [expired]: ready(bundle("b".repeat(64), owner), true),
        [revoked]: { status: "revoked" },
        [invalid]: { status: "invalid" },
      },
    });
    const state = await quiet(service.createDiscoverFeed("global").state$);
    expect(state.cards.map((c) => [c.link, c.sharer])).toEqual([[good, owner]]);
  });

  it("counts still-resolving listings as pending", async () => {
    const owner = pk();
    const link = buildInviteLink("https://x.example", pk(), newInviteToken(), STOCK_RELAYS);
    const resolution = new Subject<BundleState>();
    const { service } = setup({ events: [listing(owner, link)], bundles: { [link]: resolution } });
    const feed = service.createDiscoverFeed("global");
    await until(feed.state$, (s) => !s.loading && s.pending === 1);
    resolution.next(ready(bundle("d".repeat(64), owner)));
    const state = await until(feed.state$, (s) => s.cards.length === 1);
    expect(state.pending).toBe(0);
  });
});

describe("Discover feed: deletions", () => {
  it("honours only the listing author's own deletion", async () => {
    const owner = pk(), other = pk();
    const kept = buildInviteLink("https://x.example", pk(), newInviteToken(), STOCK_RELAYS);
    const gone = buildInviteLink("https://x.example", pk(), newInviteToken(), STOCK_RELAYS);
    const keptListing = listing(owner, kept);
    const goneListing = listing(owner, gone);
    const { service, pool } = setup({
      events: [keptListing, goneListing, deletion(owner, [goneListing.id]), deletion(other, [keptListing.id])],
      bundles: { [kept]: ready(bundle("1".repeat(64), owner)), [gone]: ready(bundle("2".repeat(64), owner)) },
    });
    const feed = service.createDiscoverFeed("global");
    const state = await until(feed.state$, (s) => settled(s) && s.cards.length === 1 &&
      pool.requests.some((f) => f.some((x) => x.kinds?.includes(5))));
    await new Promise((r) => setTimeout(r, 50));
    const latest = await firstValueFrom(feed.state$);
    expect(state.cards.map((c) => c.link)).toEqual([kept]);
    expect(latest.cards.map((c) => c.link)).toEqual([kept]);
    const deletionRequest = pool.requests.flat().find((f) => f.kinds?.includes(5))!;
    expect(deletionRequest["#e"]).toEqual(expect.arrayContaining([keptListing.id, goneListing.id]));
    expect(deletionRequest.authors).toEqual([owner]);
  });

  it("chunks deletion filters by 100 ids with the listings' authors", () => {
    const a = pk(), b = pk();
    const listings = Array.from({ length: 150 }, (_, i) => ({ id: id(), pubkey: i < 100 ? a : b }));
    const filters = deletionFilters(listings);
    expect(filters).toHaveLength(2);
    expect(filters[0]).toMatchObject({ kinds: [5], authors: [a] });
    expect(filters[0]["#e"]).toHaveLength(100);
    expect(filters[1]).toMatchObject({ authors: [b] });
  });
});

describe("Discover feed: network scope", () => {
  it("shows the viewer, follows and follows of follows, not strangers or muted authors", async () => {
    const viewer = pk(), follow = pk(), hop = pk(), stranger = pk(), muted = pk();
    const people = { viewer, follow, hop, stranger, muted };
    const links = Object.fromEntries(Object.keys(people).map((k) => [k, buildInviteLink("https://x.example", pk(), newInviteToken(), STOCK_RELAYS)]));
    const events = Object.entries(people).map(([k, p]) => listing(p, links[k]));
    const bundles = Object.fromEntries(Object.entries(people).map(([k, p], i) => [links[k], ready(bundle(String(i).repeat(64), p))]));
    const { service, ensureSocialGraph, pool } = setup({
      viewer, events, bundles, graph: view(viewer, { [follow]: 1, [hop]: 2, [muted]: 1 }, [muted]),
    });
    const state = await until(service.createDiscoverFeed("network").state$, (s) => settled(s) && s.cards.length > 0);
    expect(new Set(state.cards.map((c) => c.sharer))).toEqual(new Set([viewer, follow, hop]));
    expect(state.graphLoading).toBe(false);
    expect(ensureSocialGraph).toHaveBeenCalledWith(viewer);
    // The close network gets its own author filter so its listings are not buried.
    const authored = pool.requests.flat().find((f) => f.kinds?.includes(3314) && f.authors);
    expect(authored?.authors).toEqual([viewer, follow].sort());
  });

  it("shows only the viewer's own listings while the graph loads", async () => {
    const viewer = pk(), other = pk();
    const own = buildInviteLink("https://x.example", pk(), newInviteToken(), STOCK_RELAYS);
    const theirs = buildInviteLink("https://x.example", pk(), newInviteToken(), STOCK_RELAYS);
    const { service, graph$, graphStatus$ } = setup({
      viewer,
      events: [listing(viewer, own), listing(other, theirs)],
      bundles: { [own]: ready(bundle("e".repeat(64), viewer)), [theirs]: ready(bundle("f".repeat(64), other)) },
      graphState: "loading",
    });
    const feed = service.createDiscoverFeed("network");
    const loading = await until(feed.state$, (s) => settled(s) && s.cards.length === 1);
    expect(loading.graphLoading).toBe(true);
    expect(loading.cards[0].sharer).toBe(viewer);
    graph$.next(view(viewer, { [other]: 2 }));
    graphStatus$.next({ state: "ready" });
    const loaded = await until(feed.state$, (s) => s.cards.length === 2);
    expect(loaded.graphLoading).toBe(false);
  });

  it("ignores a graph rooted at another account", async () => {
    const viewer = pk(), other = pk();
    const theirs = buildInviteLink("https://x.example", pk(), newInviteToken(), STOCK_RELAYS);
    const { service } = setup({
      viewer, events: [listing(other, theirs)], bundles: { [theirs]: ready(bundle("f".repeat(64), other)) },
      graph: view(pk(), { [other]: 1 }),
    });
    const state = await until(service.createDiscoverFeed("network").state$, (s) => !s.loading);
    expect(state.cards).toEqual([]);
  });

  it("is empty and idle without an account", async () => {
    const { service, active$, ensureSocialGraph } = setup();
    active$.next(undefined);
    const state = await until(service.createDiscoverFeed("network").state$, (s) => !s.loading);
    expect(state).toMatchObject({ cards: [], exhausted: true, graphLoading: false });
    expect(ensureSocialGraph).not.toHaveBeenCalled();
  });

  it("chunks the close network into author filters", () => {
    const viewer = pk();
    const follows = Object.fromEntries(Array.from({ length: AUTHORS_PER_FILTER + 5 }, () => [pk(), 1]));
    const authors = closeAuthors(view(viewer, { ...follows, [pk()]: 2 }), viewer);
    expect(authors).toHaveLength(AUTHORS_PER_FILTER + 6);
    const filters = listingFilters(authors);
    expect(filters.map((f) => f.authors?.length)).toEqual([undefined, AUTHORS_PER_FILTER, 6]);
  });
});

describe("Discover feed: paging", () => {
  it("loads older listings on demand and reports when exhausted", async () => {
    const owner = pk();
    const recent = buildInviteLink("https://x.example", pk(), newInviteToken(), STOCK_RELAYS);
    const old = buildInviteLink("https://x.example", pk(), newInviteToken(), STOCK_RELAYS);
    const ancient = buildInviteLink("https://x.example", pk(), newInviteToken(), STOCK_RELAYS);
    const { service } = setup({
      events: [
        listing(owner, recent, now() - 3600), listing(owner, old, now() - INITIAL_SPAN - 86400),
        // Past the 3-year floor: never shown.
        listing(owner, ancient, now() - MAX_SPAN - 86400),
      ],
      bundles: {
        [recent]: ready(bundle("1".repeat(64), owner)), [old]: ready(bundle("2".repeat(64), owner)),
        [ancient]: ready(bundle("4".repeat(64), owner)),
      },
    });
    const feed = service.createDiscoverFeed("global");
    const first = await quiet(feed.state$);
    expect(first.cards.map((c) => c.link)).toEqual([recent]);
    expect(first.exhausted).toBe(false);

    feed.loadOlder();
    const second = await until(feed.state$, (s) => settled(s) && s.cards.length === 2);
    expect(second.cards.map((c) => c.link)).toEqual([recent, old]);

    for (let i = 0; i < 10 && !(await quiet(feed.state$)).exhausted; i++) feed.loadOlder();
    const last = await until(feed.state$, (s) => s.exhausted);
    expect(last.loading).toBe(false);
    expect(last.cards.map((c) => c.link)).toEqual([recent, old]);
  });

  it("defers loadOlder until the current window has loaded", async () => {
    const owner = pk();
    const old = buildInviteLink("https://x.example", pk(), newInviteToken(), STOCK_RELAYS);
    const { service } = setup({
      events: [listing(owner, old, now() - INITIAL_SPAN - 86400)],
      bundles: { [old]: ready(bundle("3".repeat(64), owner)) },
    });
    const feed = service.createDiscoverFeed("global");
    subs.push(feed.state$.subscribe());
    feed.loadOlder();
    feed.loadOlder();
    const state = await until(feed.state$, (s) => s.cards.length === 1);
    expect(state.cards[0].link).toBe(old);
  });
});

describe("Discover feed: joined flag and lifecycle", () => {
  it("updates joined as the viewer's communities change", async () => {
    const owner = pk();
    const link = buildInviteLink("https://x.example", pk(), newInviteToken(), STOCK_RELAYS);
    const cid = "9".repeat(64);
    const { service, joined$ } = setup({ events: [listing(owner, link)], bundles: { [link]: ready(bundle(cid, owner)) } });
    const feed = service.createDiscoverFeed("global");
    await until(feed.state$, (s) => s.cards.length === 1 && !s.cards[0].joined);
    joined$.next(new Set([cid]));
    const joined = await until(feed.state$, (s) => s.cards[0]?.joined === true);
    expect(joined.cards[0].cid).toBe(cid);
  });

  it("shares one feed per scope and tears it down with its last subscriber", async () => {
    const { service, joined$, pool } = setup();
    const feed = service.createDiscoverFeed("global");
    expect(service.createDiscoverFeed("global")).toBe(feed);
    expect(service.createDiscoverFeed("network")).not.toBe(feed);
    const a = feed.state$.subscribe();
    const b = feed.state$.subscribe();
    await firstValueFrom(feed.state$.pipe(filter((s) => !s.loading), timeout(3000)));
    expect(joined$.observed).toBe(true);
    a.unsubscribe();
    expect(joined$.observed).toBe(true);
    b.unsubscribe();
    expect(joined$.observed).toBe(false);
    expect(pool.open).toBe(0);
  });

  it("restarts on an account switch", async () => {
    const first = pk(), second = pk();
    const link = buildInviteLink("https://x.example", pk(), newInviteToken(), STOCK_RELAYS);
    const { service, active$, ensureSocialGraph } = setup({
      viewer: first, events: [listing(first, link)], bundles: { [link]: ready(bundle("7".repeat(64), first)) },
      graphState: "loading",
    });
    const feed = service.createDiscoverFeed("network");
    await until(feed.state$, (s) => s.cards.length === 1);
    active$.next(second);
    const switched = await until(feed.state$, (s) => !s.loading);
    expect(switched.cards).toEqual([]);
    expect(ensureSocialGraph).toHaveBeenLastCalledWith(second);
  });
});
