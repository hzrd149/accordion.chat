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

const {
  createDiscoverService, INITIAL_SPAN, MAX_SPAN, AUTHORS_PER_FILTER, DISPLAY_STEP, MAX_PAGES_PER_WINDOW, closeAuthors,
  deletionFilters, listingFilters,
} =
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

type Behaviour = "ok" | "error" | "silent";

/** A relay that answers each filter newest first, honouring since/until/limit. `behave` can fail a request. */
function fakePool(events: NostrEvent[], behave: (relays: string[], filters: Filter[], n: number) => Behaviour = () => "ok") {
  const requests: Filter[][] = [];
  let open = 0;
  return {
    events,
    requests,
    get open() { return open; },
    request: (relays: string[], filters: Filter[]) => new Observable<NostrEvent>((sub) => {
      requests.push(filters);
      const behaviour = behave(relays, filters, requests.length);
      open++;
      const timer = setTimeout(() => {
        if (behaviour === "silent") return;
        if (behaviour === "error") return sub.error(new Error("relay down"));
        for (const e of answer(events, filters)) sub.next(e);
        sub.complete();
      }, 1);
      return () => { clearTimeout(timer); open--; };
    }),
  };
}

function answer(events: NostrEvent[], filters: Filter[]) {
  const out = new Map<string, NostrEvent>();
  for (const f of filters) {
    const matched = events.filter((e) => matchFilter(f, e)).sort((a, b) => b.created_at - a.created_at);
    for (const e of matched.slice(0, f.limit ?? Infinity)) out.set(e.id, e);
  }
  return [...out.values()];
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
  relays?: string[];
  behave?: (relays: string[], filters: Filter[], n: number) => Behaviour;
  cache?: NostrEvent[];
  deps?: Partial<DiscoverDeps>;
}

function setup(opts: Setup = {}) {
  const pool = fakePool(opts.events ?? [], opts.behave);
  const store = new EventStore();
  store.verifyEvent = () => true;
  const active$ = new BehaviorSubject<string | undefined>(opts.viewer ?? pk());
  const graph$ = new BehaviorSubject<SocialGraphView | undefined>(opts.graph);
  const graphStatus$ = new BehaviorSubject<{ state: "idle" | "restoring" | "loading" | "ready" | "error"; error?: string }>(
    { state: opts.graphState ?? (opts.graph ? "ready" : "loading") });
  const joined$ = new BehaviorSubject<ReadonlySet<string>>(new Set());
  const ensureSocialGraph = vi.fn(async (_pubkey: string) => {});
  const resolveBundle = vi.fn((link: string) => {
    const state = opts.bundles?.[link];
    if (!state) return of<BundleState[]>({ status: "loading" }, { status: "missing" });
    return state instanceof Observable ? state : of<BundleState[]>({ status: "loading" }, state);
  });
  const cacheRequests: Filter[][] = [];
  const cache = opts.cache && (async (filters: Filter[]) => {
    cacheRequests.push(filters);
    return answer(opts.cache!, filters);
  });
  const deps: DiscoverDeps = {
    pool, eventStore: store, cache, activePubkey$: active$, relays$: () => of(opts.relays ?? [RELAY]),
    socialGraph$: graph$, socialGraphStatus$: graphStatus$, ensureSocialGraph, resolveBundle,
    joined$, now, batchMs: 5, keepAliveMs: 0, ...opts.deps,
  };
  const service = createDiscoverService(deps);
  return { pool, store, active$, graph$, graphStatus$, joined$, ensureSocialGraph, resolveBundle, service, cacheRequests };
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

const link = () => buildInviteLink("https://x.example", pk(), newInviteToken(), STOCK_RELAYS);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Every state the feed emits from now on. */
function record(state$: Observable<DiscoverFeedState>) {
  const states: DiscoverFeedState[] = [];
  subs.push(state$.subscribe((s) => states.push(s)));
  return states;
}

describe("Discover feed: relay failures", () => {
  it("settles once with a failing relay and stays settled while it retries", async () => {
    const owner = pk(), good = link();
    let dead = 0;
    const { service } = setup({
      relays: [RELAY, "wss://dead.test/"],
      events: [listing(owner, good)],
      bundles: { [good]: ready(bundle("1".repeat(64), owner)) },
      behave: (relays, filters) => {
        if (!relays.includes("wss://dead.test/")) return "ok";
        if (filters.some((f) => f.kinds?.includes(3314))) dead++;
        return "error";
      },
      deps: { relayRetryMs: 10 },
    });
    const feed = service.createDiscoverFeed("global");
    await until(feed.state$, (s) => settled(s) && s.cards.length === 1);
    const after = record(feed.state$);
    const retried = dead + 2;
    // The dead relay is retried with backoff (10, 20, 40 ms...).
    for (let i = 0; i < 100 && dead < retried; i++) await sleep(10);
    await sleep(20);
    expect(dead).toBeGreaterThanOrEqual(retried);
    expect(after.every((s) => !s.loading && s.cards.length === 1)).toBe(true);
  });

  it("with every relay failing, settles, widens to exhausted and never flickers back", async () => {
    const { service, pool } = setup({
      relays: [RELAY, "wss://dead.test/"], behave: () => "error", deps: { relayRetryMs: 10 },
    });
    const feed = service.createDiscoverFeed("global");
    const first = await until(feed.state$, (s) => !s.loading);
    expect(first.exhausted).toBe(false);
    feed.loadOlder();
    await until(feed.state$, (s) => s.exhausted);
    const after = record(feed.state$);
    const before = pool.requests.length;
    await sleep(200);
    expect(pool.requests.length).toBeGreaterThan(before);
    expect(after.length).toBeGreaterThan(0);
    expect(after.every((s) => s.exhausted && !s.loading)).toBe(true);
  });
});

describe("Discover feed: deletion recovery", () => {
  it("applies a deletion found only in the cache", async () => {
    const owner = pk(), gone = link();
    const goneListing = listing(owner, gone);
    const { service, cacheRequests } = setup({
      events: [goneListing],
      cache: [deletion(owner, [goneListing.id])],
      bundles: { [gone]: ready(bundle("2".repeat(64), owner)) },
    });
    const feed = service.createDiscoverFeed("global");
    await until(feed.state$, (s) => settled(s) && cacheRequests.some((f) => f.some((x) => x.kinds?.includes(5))));
    const state = await quiet(feed.state$);
    expect(state.cards).toEqual([]);
  });

  it("retries a failed deletion lookup", async () => {
    const owner = pk(), gone = link();
    const goneListing = listing(owner, gone);
    let deletionLookups = 0;
    const { service } = setup({
      events: [goneListing, deletion(owner, [goneListing.id])],
      bundles: { [gone]: ready(bundle("2".repeat(64), owner)) },
      behave: (_relays, filters) => (filters.some((f) => f.kinds?.includes(5)) && ++deletionLookups === 1 ? "error" : "ok"),
      deps: { deletionRetryMs: [20] },
    });
    const feed = service.createDiscoverFeed("global");
    await until(feed.state$, (s) => s.cards.length === 1);
    const state = await until(feed.state$, (s) => settled(s) && s.cards.length === 0);
    expect(state.cards).toEqual([]);
    expect(deletionLookups).toBe(2);
  });
});

describe("Discover feed: bundle recovery and expiry", () => {
  it("resolves a missing bundle again after the backoff", async () => {
    const owner = pk(), late = link();
    const resolutions: BundleState[] = [{ status: "missing" }, ready(bundle("3".repeat(64), owner))];
    const { service, resolveBundle } = setup({ events: [listing(owner, late)], deps: { bundleRetryMs: [300] } });
    resolveBundle.mockImplementation(() => of<BundleState[]>({ status: "loading" }, resolutions.shift() ?? { status: "missing" }));
    const feed = service.createDiscoverFeed("global");
    const missing = await quiet(feed.state$);
    expect(missing.cards).toEqual([]);
    expect(resolveBundle).toHaveBeenCalledTimes(1);
    const found = await until(feed.state$, (s) => s.cards.length === 1);
    expect(found.cards[0].link).toBe(late);
    expect(resolveBundle).toHaveBeenCalledTimes(2);
  });

  it("drops a bundle whose expiry has passed since it resolved", async () => {
    const owner = pk(), soon = link();
    const expires_at = (now() - 5) * 1000;
    const { service } = setup({
      events: [listing(owner, soon)],
      // Resolved as unexpired, but its expiry is already in the past.
      bundles: { [soon]: ready(bundle("4".repeat(64), owner, { expires_at } as Partial<InviteBundle>)) },
    });
    const state = await quiet(service.createDiscoverFeed("global").state$);
    expect(state.cards).toEqual([]);
  });
});

describe("Discover feed: window bounds", () => {
  it("hides listings the relays returned from before the window", async () => {
    const owner = pk(), recent = link(), old = link();
    const oldListing = listing(owner, old, now() - INITIAL_SPAN - 600);
    const { service, store } = setup({
      events: [listing(owner, recent), oldListing],
      bundles: { [recent]: ready(bundle("5".repeat(64), owner)), [old]: ready(bundle("6".repeat(64), owner)) },
    });
    const state = await quiet(service.createDiscoverFeed("global").state$);
    expect(store.getEvent(oldListing.id)).toBeDefined();
    expect(state.cards.map((c) => c.link)).toEqual([recent]);
  });

  it("keeps widening on one loadOlder while widenings add nothing", async () => {
    const owner = pk(), old = link();
    const { service } = setup({
      events: [listing(owner, old, now() - 200 * 86400)],
      bundles: { [old]: ready(bundle("7".repeat(64), owner)) },
    });
    const feed = service.createDiscoverFeed("global");
    await quiet(feed.state$);
    feed.loadOlder();
    const state = await until(feed.state$, (s) => s.cards.length === 1);
    expect(state.cards[0].link).toBe(old);
  });

  it("caps a flood: a bounded number of pages and bundle resolutions", async () => {
    const spammer = pk();
    const events = Array.from({ length: 2000 }, (_, i) => listing(spammer, link(), now() - 60 - i * 10));
    const { service, pool, resolveBundle } = setup({ events });
    const feed = service.createDiscoverFeed("global");
    const state = await quiet(feed.state$);
    const listingPages = pool.requests.filter((f) => f.some((x) => x.kinds?.includes(3314)));
    expect(listingPages.length).toBeLessThanOrEqual(MAX_PAGES_PER_WINDOW + 1);
    expect(resolveBundle).toHaveBeenCalledTimes(DISPLAY_STEP);
    expect(state.exhausted).toBe(false);

    // The next call reveals more of what is loaded, without paging.
    feed.loadOlder();
    await sleep(50);
    expect(resolveBundle).toHaveBeenCalledTimes(DISPLAY_STEP * 2);
    expect(pool.requests.filter((f) => f.some((x) => x.kinds?.includes(3314)))).toHaveLength(listingPages.length);
  });
});

describe("Discover feed: identity and lifecycle", () => {
  it("keeps unchanged cards, and the state, across unrelated emissions", async () => {
    const owner = pk(), a = link(), b = link();
    const cidA = "a".repeat(64), cidB = "b".repeat(64);
    const { service, joined$ } = setup({
      events: [listing(owner, a, now() - 100), listing(owner, b, now() - 200)],
      bundles: { [a]: ready(bundle(cidA, owner)), [b]: ready(bundle(cidB, owner)) },
    });
    const feed = service.createDiscoverFeed("global");
    const before = await until(feed.state$, (s) => settled(s) && s.cards.length === 2);
    joined$.next(new Set([cidA]));
    const after = await until(feed.state$, (s) => s.cards[0]?.joined === true);
    expect(after.cards[0]).not.toBe(before.cards[0]);
    expect(after.cards[1]).toBe(before.cards[1]);
    const emitted = record(feed.state$);
    joined$.next(new Set([cidA]));
    await sleep(50);
    expect(emitted).toEqual([after]);
    expect(emitted[0]).toBe(after);
  });

  it("reuses the running feed within the keep-alive grace", async () => {
    const owner = pk(), l = link();
    const { service, pool, resolveBundle } = setup({
      events: [listing(owner, l)], bundles: { [l]: ready(bundle("8".repeat(64), owner)) }, deps: { keepAliveMs: 500 },
    });
    const feed = service.createDiscoverFeed("global");
    const first = feed.state$.subscribe();
    const state = await firstValueFrom(feed.state$.pipe(filter((s) => settled(s) && s.cards.length === 1), timeout(3000)));
    first.unsubscribe();
    const requests = pool.requests.length;
    await sleep(20);
    const replayed = await firstValueFrom(feed.state$);
    expect(replayed).toBe(state);
    expect(pool.requests.length).toBe(requests);
    expect(resolveBundle).toHaveBeenCalledTimes(1);
  });

  it("stops the Global feed as soon as its last subscriber leaves, while Network lingers", async () => {
    const viewer = pk(), l = link();
    const { service, pool, resolveBundle } = setup({
      viewer, graph: view(viewer, {}), events: [listing(viewer, l)], bundles: { [l]: ready(bundle("9".repeat(64), viewer)) },
      deps: { keepAliveMs: { network: 200 } },
    });
    const global = service.createDiscoverFeed("global");
    const sub = global.state$.subscribe();
    await firstValueFrom(global.state$.pipe(filter((s) => settled(s) && s.cards.length === 1), timeout(3000)));
    sub.unsubscribe();
    expect(pool.open).toBe(0);
    await firstValueFrom(global.state$.pipe(filter((s) => settled(s) && s.cards.length === 1), timeout(3000)));
    expect(resolveBundle).toHaveBeenCalledTimes(2);

    const network = service.createDiscoverFeed("network");
    const first = network.state$.subscribe();
    const state = await firstValueFrom(network.state$.pipe(filter((s) => settled(s) && s.cards.length === 1), timeout(3000)));
    first.unsubscribe();
    expect(await firstValueFrom(network.state$)).toBe(state);
  });

  it("reports the graph as loading after an account switch until the new viewer's graph posts", async () => {
    const first = pk(), second = pk();
    const { service, active$, graph$, graphStatus$, ensureSocialGraph } = setup({
      viewer: first, graph: view(first, {}), graphState: "ready",
    });
    let post!: () => void;
    ensureSocialGraph.mockImplementation(async (pubkey: string) => {
      if (pubkey === second) await new Promise<void>((r) => (post = r));
    });
    const feed = service.createDiscoverFeed("network");
    await until(feed.state$, (s) => !s.loading && !s.graphLoading);
    active$.next(second);
    // The stale status still says "ready" for the first account.
    const switched = await until(feed.state$, (s) => !s.loading);
    expect(switched.graphLoading).toBe(true);
    await sleep(30);
    expect((await firstValueFrom(feed.state$)).graphLoading).toBe(true);

    graphStatus$.next({ state: "error", error: "no relays" });
    graph$.next(undefined);
    post();
    const failed = await until(feed.state$, (s) => s.graphError !== null);
    expect(failed).toMatchObject({ graphLoading: false, graphError: "no relays" });
  });
});
