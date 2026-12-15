import { describe, expect, it } from "vitest";
import type { InviteBundle } from "@applesauce/concord";
import {
  STOCK_RELAYS,
  buildInviteLink,
  channelGroupKey,
  controlGroupKey,
  guestbookGroupKey,
  newInviteToken,
  parseInviteLink,
} from "@applesauce/concord/helpers";
import type { NostrEvent } from "applesauce-core/helpers";
import { SocialGraph } from "nostr-social-graph";
import { generateSecretKey, getPublicKey, nip19 } from "nostr-tools";
import { fromHex } from "./bytes";
import {
  DISCOVER_LISTING_KIND,
  activityBatches,
  activityByCommunity,
  buildListing,
  buildListingDeletion,
  chunk,
  creatorPubkey,
  extractInviteLink,
  filterDiscoverCards,
  foldListings,
  formatAge,
  inNetwork,
  listingAuthorized,
  listingFromEvent,
  listingIds,
  listingKey,
  listingStanding,
  localInviteLink,
  outsideNetworkGraph,
  pickListings,
  sharerRank,
  streamAuthors,
  type ActivityTarget,
  type DiscoverListing,
  type ListingStanding,
} from "./discover";

const pk = () => getPublicKey(generateSecretKey());
const hex = (byte: string) => byte.repeat(32);

const signerA = pk();
const signerB = pk();
const linkA = buildInviteLink("https://armada.buzz", signerA, newInviteToken(), STOCK_RELAYS);
const linkB = buildInviteLink("https://accordion.example", signerB, newInviteToken(), ["wss://relay.example.com"]);
const bareA = linkA.slice(linkA.indexOf("naddr1"));
/** A link from Armada's own test suite (ChatContent.invites.test.tsx); its token is a test value. */
const ARMADA_LINK =
  "https://poster.place/invite/naddr1qvzqqqyzz5pzq3hjhx37t4u9uw5gthnmm3v62q3a5tqfxxqkze640quspp5rydekqqqqxw75uz#BAADAQIDAfAUHIPFIc91LplzbDY0bg";

let seq = 0;
function event(kind: number, pubkey: string, content: string, created_at: number, tags: string[][] = []): NostrEvent {
  return { id: (++seq).toString(16).padStart(64, "0"), kind, pubkey, content, created_at, tags, sig: "" };
}
const listing = (pubkey: string, link: string, at: number) => event(DISCOVER_LISTING_KIND, pubkey, link, at);
const deletion = (pubkey: string, ids: string[], at = 9999) =>
  event(5, pubkey, "", at, [...ids.map((id) => ["e", id]), ["k", "3314"]]);

describe("extractInviteLink", () => {
  it("reads a full URL", () => {
    expect(extractInviteLink(linkA)).toEqual({ link: linkA, linkSigner: signerA });
  });

  it("reads a bare naddr#fragment", () => {
    expect(extractInviteLink(bareA)).toEqual({ link: bareA, linkSigner: signerA });
  });

  it("reads a nostr: prefixed naddr#fragment without the prefix", () => {
    expect(extractInviteLink(`nostr:${bareA}`)).toEqual({ link: bareA, linkSigner: signerA });
    expect(extractInviteLink(`join (NOSTR:${bareA})`)).toEqual({ link: bareA, linkSigner: signerA });
    expect(extractInviteLink(`https://njump.me/nostr:${bareA}`)).toBeNull();
    expect(extractInviteLink(`xnostr:${bareA}`)).toBeNull();
  });

  it("finds the link inside surrounding text", () => {
    expect(extractInviteLink(`Join us! ${linkB} see you there`)).toEqual({ link: linkB, linkSigner: signerB });
  });

  it("takes the first valid link", () => {
    const broken = `naddr1qqqqqq#${"A".repeat(10)}`;
    expect(extractInviteLink(`${broken} ${linkB} ${linkA}`)?.link).toBe(linkB);
  });

  it("reads an Armada-format link", () => {
    const found = extractInviteLink(`join ${ARMADA_LINK}`);
    expect(found?.link).toBe(ARMADA_LINK);
    expect(found?.linkSigner).toMatch(/^[0-9a-f]{64}$/);
    expect(buildListing(ARMADA_LINK, 1)?.content).toBe(ARMADA_LINK);
  });

  it("reads an uppercase naddr", () => {
    const upper = `${bareA.slice(0, bareA.indexOf("#")).toUpperCase()}${bareA.slice(bareA.indexOf("#"))}`;
    expect(extractInviteLink(upper)).toEqual({ link: upper, linkSigner: signerA });
  });

  it("rejects an naddr without a fragment", () => {
    expect(extractInviteLink(linkA.slice(0, linkA.indexOf("#")))).toBeNull();
  });

  it("rejects junk", () => {
    expect(extractInviteLink("")).toBeNull();
    expect(extractInviteLink("hello https://example.com/invite/#abc")).toBeNull();
  });
});

describe("listingFromEvent", () => {
  it("accepts only kind 3314", () => {
    const ev = listing(pk(), linkA, 1);
    expect(listingFromEvent(ev)).toEqual({ event: ev, link: linkA, linkSigner: signerA, copies: [] });
    expect(listingFromEvent({ ...ev, kind: 1 })).toBeNull();
  });

  it("rejects empty content", () => {
    expect(listingFromEvent(listing(pk(), "", 1))).toBeNull();
  });
});

describe("foldListings", () => {
  const owner = pk();

  it("drops a listing deleted by its author", () => {
    const ev = listing(owner, linkA, 10);
    expect(foldListings([ev, deletion(owner, [ev.id])])).toEqual([]);
  });

  it("ignores a deletion by someone else", () => {
    const ev = listing(owner, linkA, 10);
    expect(foldListings([ev, deletion(pk(), [ev.id])]).map((l) => l.event.id)).toEqual([ev.id]);
  });

  it("keeps the newest copy per link and sharer, older ids in copies", () => {
    const old1 = listing(owner, linkA, 10);
    const old2 = listing(owner, bareA, 20);
    const newest = listing(owner, linkA, 30);
    const other = listing(owner, linkB, 25);
    const folded = foldListings([old1, newest, other, old2]);
    expect(folded.map((l) => l.event.id)).toEqual([newest.id, other.id]);
    expect(folded[0].copies).toEqual([old1.id, old2.id].sort());
    expect(listingIds(folded[0])).toEqual([newest.id, ...[old1.id, old2.id].sort()]);
  });

  it("keeps the older copy standing when only the newest is deleted", () => {
    const old = listing(owner, linkA, 10);
    const newest = listing(owner, linkA, 20);
    const folded = foldListings([old, newest, deletion(owner, [newest.id])]);
    expect(folded).toHaveLength(1);
    expect(folded[0].event.id).toBe(old.id);
    expect(folded[0].copies).toEqual([]);
  });

  it("does not let another sharer's newer copy bury a listing", () => {
    const mine = listing(owner, linkA, 10);
    const theirs = listing(pk(), linkA, 20);
    expect(foldListings([mine, theirs]).map((l) => l.event.id)).toEqual([theirs.id, mine.id]);
  });
});

describe("listingAuthorized and sharerRank", () => {
  const owner = pk();
  const creator = pk();

  it("ranks the owner first", () => {
    const bundle = { owner, creator_npub: nip19.npubEncode(creator) };
    expect(listingAuthorized(bundle, owner)).toBe(true);
    expect(sharerRank(bundle, owner)).toBe(0);
  });

  it("accepts the creator as hex", () => {
    const bundle = { owner, creator_npub: creator };
    expect(creatorPubkey(bundle)).toBe(creator);
    expect(listingAuthorized(bundle, creator)).toBe(true);
    expect(sharerRank(bundle, creator)).toBe(2);
  });

  it("accepts the creator as npub", () => {
    const bundle = { owner, creator_npub: nip19.npubEncode(creator) };
    expect(creatorPubkey(bundle)).toBe(creator);
    expect(sharerRank(bundle, creator)).toBe(2);
  });

  it("refuses a stranger", () => {
    const bundle = { owner, creator_npub: creator };
    expect(listingAuthorized(bundle, pk())).toBe(false);
    expect(sharerRank(bundle, pk())).toBeUndefined();
  });

  it("refuses everyone but the owner when creator_npub is malformed", () => {
    for (const creator_npub of ["npub1garbage", nip19.noteEncode(creator), creator.toUpperCase(), ""]) {
      const bundle = { owner, creator_npub };
      expect(creatorPubkey(bundle)).toBeUndefined();
      expect(listingAuthorized(bundle, creator)).toBe(false);
      expect(listingAuthorized(bundle, owner)).toBe(true);
    }
  });
});

describe("pickListings", () => {
  const entry = (at: number) => ({ event: listing(pk(), linkA, at) }) as Pick<DiscoverListing, "event">;
  const pick = (entries: Pick<DiscoverListing, "event">[], standings: (ListingStanding | null | undefined)[]) =>
    pickListings(entries, (e) => standings[entries.indexOf(e)]);

  it("prefers the owner over a creator with a newer epoch", () => {
    const [a, b] = [entry(10), entry(20)];
    expect(pick([a, b], [
      { communityId: "c", epoch: 1, sharerRank: 0 },
      { communityId: "c", epoch: 2, sharerRank: 2 },
    ])).toEqual([a]);
  });

  it("prefers the newer epoch within a rank", () => {
    const [a, b] = [entry(20), entry(10)];
    expect(pick([a, b], [
      { communityId: "c", epoch: 1, sharerRank: 2 },
      { communityId: "c", epoch: 2, sharerRank: 2 },
    ])).toEqual([b]);
  });

  it("prefers the owner over the creator at the same epoch", () => {
    const [a, b] = [entry(20), entry(10)];
    expect(pick([a, b], [
      { communityId: "c", epoch: 1, sharerRank: 2 },
      { communityId: "c", epoch: 1, sharerRank: 0 },
    ])).toEqual([b]);
  });

  it("falls back to the newest listing", () => {
    const [a, b] = [entry(10), entry(20)];
    expect(pick([a, b], [
      { communityId: "c", epoch: 1, sharerRank: 0 },
      { communityId: "c", epoch: 1, sharerRank: 0 },
    ])).toEqual([b]);
  });

  it("breaks a same-timestamp tie by the lower event id, whatever the input order", () => {
    const [a, b] = [entry(10), entry(10)];
    const low = a.event.id < b.event.id ? a : b;
    const standing = { communityId: "c", epoch: 1, sharerRank: 0 };
    expect(pick([a, b], [standing, standing])).toEqual([low]);
    expect(pick([b, a], [standing, standing])).toEqual([low]);
  });

  it("keeps unresolved entries and one per community, in order", () => {
    const [a, b, c, d] = [entry(10), entry(20), entry(30), entry(40)];
    expect(pick([a, b, c, d], [
      undefined,
      { communityId: "x", epoch: 0, sharerRank: 0 },
      { communityId: "y", epoch: 0, sharerRank: 0 },
      undefined,
    ])).toEqual([a, b, c, d]);
  });

  it("drops entries whose standing is null", () => {
    const [a, b] = [entry(10), entry(20)];
    expect(pick([a, b], [null, { communityId: "x", epoch: 0, sharerRank: 0 }])).toEqual([b]);
  });

  describe("with real bundles", () => {
    const owner = pk();
    const creator = pk();
    const cid = hex("11");
    const bundle = (creator_npub: string, root_epoch: number, community_root = hex("22")) =>
      ({ owner, creator_npub, community_id: cid, community_root, root_epoch }) as Pick<
        InviteBundle,
        "owner" | "creator_npub" | "community_id" | "community_root" | "root_epoch"
      >;
    type Entry = DiscoverListing & { bundle: ReturnType<typeof bundle> };
    const resolved = (sharer: string, link: string, at: number, b: ReturnType<typeof bundle>): Entry => ({
      ...listingFromEvent(listing(sharer, link, at))!,
      bundle: b,
    });
    const standing = (e: Entry) => listingStanding(e.bundle, e.event.pubkey);

    it("keeps the owner's card against a self-minted link with a forged epoch", () => {
      const ownerCard = resolved(owner, linkA, 10, bundle(nip19.npubEncode(creator), 1));
      const attacker = pk();
      // The attacker copies the public owner into a bundle they mint, naming themselves creator.
      const forged = resolved(attacker, linkB, 20, bundle(nip19.npubEncode(attacker), 999_999, hex("ee")));
      expect(standing(forged)).toEqual({ communityId: cid, epoch: 999_999, sharerRank: 2 });
      expect(pickListings([forged, ownerCard], standing)).toEqual([ownerCard]);
    });

    it("drops a stranger's repost of the owner's link", () => {
      const b = bundle(nip19.npubEncode(creator), 1);
      const ownerCard = resolved(owner, linkA, 10, b);
      const repost = resolved(pk(), linkA, 20, b);
      expect(standing(repost)).toBeNull();
      expect(listingKey(repost)).not.toBe(listingKey(ownerCard));
      expect(pickListings([repost, ownerCard], standing)).toEqual([ownerCard]);
    });

    it("drops a stranger's repost even when it is the only listing", () => {
      const repost = resolved(pk(), linkA, 20, bundle(creator, 1));
      expect(pickListings([repost], standing)).toEqual([]);
    });
  });
});

describe("buildListing and buildListingDeletion", () => {
  it("builds the listing shape", () => {
    expect(buildListing(` ${linkA}\n`, 100)).toEqual({ kind: 3314, content: linkA, tags: [], created_at: 100 });
  });

  it("returns null for an invalid link", () => {
    expect(buildListing("https://example.com/invite/naddr1abc#xyz")).toBeNull();
    expect(buildListing(`see ${linkA}`)).toBeNull();
    expect(buildListing(`${linkA} thanks`)).toBeNull();
    const query = linkA.replace("#", "?ref=x#");
    expect(buildListing(query)).toBeNull();
    expect(buildListing("")).toBeNull();
  });

  it("builds the k-tagged deletion", () => {
    expect(buildListingDeletion(["a", "b", "a"], 100)).toEqual({
      kind: 5,
      content: "",
      tags: [["e", "a"], ["e", "b"], ["k", "3314"]],
      created_at: 100,
    });
    expect(buildListingDeletion([])).toBeNull();
  });

  it("round-trips through the reader", () => {
    const template = buildListing(linkA)!;
    expect(listingFromEvent({ ...template, id: hex("1"), pubkey: signerA, sig: "" })?.linkSigner).toBe(signerA);
  });
});

describe("activityBatches and activityByCommunity", () => {
  const now = 1_000_000;
  const relaysX = ["wss://b.example", "wss://a.example"];
  const target = (cid: string, relays = relaysX, authors = [`${cid}-pk`]): ActivityTarget => ({ cid, relays, authors });

  it("emits one until/limit:1 filter per community on each of its relays", () => {
    expect(activityBatches([target("c1")], now)).toEqual(
      ["wss://a.example/", "wss://b.example/"].map((relay) => ({
        relay,
        cids: ["c1"],
        filters: [{ kinds: [1059], authors: ["c1-pk"], until: now, limit: 1 }],
      })),
    );
  });

  it("chunks to 10 filters per REQ", () => {
    const targets = Array.from({ length: 23 }, (_, i) => target(`c${i}`, ["wss://a.example"]));
    expect(activityBatches(targets, now).map((b) => b.filters.length)).toEqual([10, 10, 3]);
  });

  it("groups per relay, so overlapping relay sets share REQs", () => {
    const batches = activityBatches(
      [
        target("c1", ["wss://a.example", "wss://b.example"]),
        target("c2", ["wss://b.example", "wss://c.example"]),
        target("c3", ["wss://c.example"]),
        target("c4", []),
      ],
      now,
    );
    expect(Object.fromEntries(batches.map((b) => [b.relay, b.cids]))).toEqual({
      "wss://a.example/": ["c1"],
      "wss://b.example/": ["c1", "c2"],
      "wss://c.example/": ["c2", "c3"],
    });
  });

  it("normalises and deduplicates relay URLs", () => {
    const batches = activityBatches(
      [target("c1"), target("c2", ["wss://A.example/", "wss://b.example", "wss://b.example/", ""])],
      now,
    );
    expect(batches.map((b) => [b.relay, b.cids])).toEqual([
      ["wss://a.example/", ["c1", "c2"]],
      ["wss://b.example/", ["c1", "c2"]],
    ]);
  });

  it("drops a repeated cid", () => {
    const batches = activityBatches([target("c1"), target("c1", relaysX, ["other"]), target("c2")], now);
    expect(batches.map((b) => b.cids)).toEqual([["c1", "c2"], ["c1", "c2"]]);
    expect(batches[0].filters.map((f) => f.authors)).toEqual([["c1-pk"], ["c2-pk"]]);
  });

  it("takes the newest wrap per community and ignores future-dated ones", () => {
    const targets = [target("c1", relaysX, ["p1", "p2"]), target("c2", relaysX, ["p3"])];
    const wrap = (pubkey: string, created_at: number) => ({ kind: 1059, pubkey, created_at });
    const result = activityByCommunity(
      targets,
      [wrap("p1", 100), wrap("p2", 300), wrap("p1", now + 1), wrap("p3", now + 60), { ...wrap("p3", 50), kind: 1 }],
      now,
    );
    expect(Object.fromEntries(result)).toEqual({ c1: 300 });
  });
});

describe("streamAuthors", () => {
  const bundle = {
    community_id: hex("11"),
    community_root: hex("22"),
    root_epoch: 3,
    control_pk: hex("33"),
    channels: [{ id: hex("44"), key: hex("55"), epoch: 7, name: "secret" }],
  } as Pick<InviteBundle, "community_id" | "community_root" | "root_epoch" | "control_pk" | "channels">;
  const root = fromHex(hex("22"));
  const cid = fromHex(hex("11"));

  it("derives the guestbook, control, private and public channel addresses", () => {
    const authors = streamAuthors(bundle, [hex("66")]);
    expect(authors).toEqual([
      guestbookGroupKey(root, cid, 3).pk,
      hex("33"),
      channelGroupKey(fromHex(hex("55")), fromHex(hex("44")), 7).pk,
      channelGroupKey(root, fromHex(hex("66")), 3).pk,
    ]);
    expect(streamAuthors(bundle, [hex("66")])).toEqual(authors);
  });

  it("derives the control address when control_pk is missing", () => {
    const { control_pk: _, ...legacy } = bundle;
    expect(streamAuthors(legacy)[1]).toBe(controlGroupKey(root, cid, 3).pk);
  });

  it("skips malformed channels and ids", () => {
    const channels = [null, { id: "zz", key: hex("55"), epoch: 1 }, { id: hex("44"), key: hex("55"), epoch: -1 }, {}];
    const authors = streamAuthors({ ...bundle, channels: channels as never }, ["nope", hex("ab").toUpperCase()]);
    expect(authors).toEqual([guestbookGroupKey(root, cid, 3).pk, hex("33")]);
  });

  it("leaves the guestbook out on request", () => {
    expect(streamAuthors(bundle, [hex("66")], { guestbook: false })).toEqual(streamAuthors(bundle, [hex("66")]).slice(1));
  });

  it("yields nothing for an unreadable root", () => {
    expect(streamAuthors({ ...bundle, community_root: "xyz" })).toEqual([]);
  });
});

describe("formatAge", () => {
  it("floors to minutes, hours or days", () => {
    expect(formatAge(0)).toBe("1m");
    expect(formatAge(59 * 60 + 59)).toBe("59m");
    expect(formatAge(3_600)).toBe("1h");
    expect(formatAge(23 * 3_600 + 3_599)).toBe("23h");
    expect(formatAge(86_400 * 45 + 5)).toBe("45d");
  });
});

describe("chunk", () => {
  it("splits into runs", () => {
    expect(chunk([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
    expect(chunk([], 3)).toEqual([]);
  });

  it("throws on a size below 1", () => {
    expect(() => chunk([1], 0)).toThrow(RangeError);
    expect(() => chunk([1], Number.NaN)).toThrow(RangeError);
  });
});

describe("inNetwork", () => {
  const [viewer, d1, d2, d3, muted] = [pk(), pk(), pk(), pk(), pk()];
  const follows = (author: string, ...targets: string[]) =>
    event(3, author, "", 100, targets.map((t) => ["p", t]));

  async function graph() {
    const g = new SocialGraph(viewer);
    g.handleEvent(
      [follows(viewer, d1), follows(d1, d2, muted), follows(d2, d3), event(10000, viewer, "", 100, [["p", muted]])],
      true,
    );
    await g.recalculateFollowDistances();
    return g;
  }

  it("accepts distances 0 to 2 and refuses 3", async () => {
    const g = await graph();
    expect(g.getFollowDistance(d3)).toBe(3);
    expect(inNetwork(g, viewer, viewer)).toBe(true);
    expect(inNetwork(g, d1, viewer)).toBe(true);
    expect(inNetwork(g, d2, viewer)).toBe(true);
    expect(inNetwork(g, d3, viewer)).toBe(false);
    expect(inNetwork(g, pk(), viewer)).toBe(false);
  });

  it("refuses an author the viewer muted", async () => {
    const g = await graph();
    expect(g.getFollowDistance(muted)).toBe(2);
    expect(inNetwork(g, muted, viewer)).toBe(false);
    expect(inNetwork(g, muted, viewer, new Set())).toBe(true);
  });

  it("removes only the muted pubkey, not the people it follows", async () => {
    const g = new SocialGraph(viewer);
    const behind = pk();
    g.handleEvent([follows(viewer, d1), follows(d1, behind), event(10000, viewer, "", 100, [["p", d1]])], true);
    await g.recalculateFollowDistances();
    expect(inNetwork(g, d1, viewer)).toBe(false);
    expect(inNetwork(g, behind, viewer)).toBe(true);
  });

  it("passes the viewer even when muted", async () => {
    const g = new SocialGraph(viewer);
    g.handleEvent([event(10000, viewer, "", 100, [["p", viewer]])], true);
    await g.recalculateFollowDistances();
    expect(inNetwork(g, viewer, viewer)).toBe(true);
    expect(inNetwork(g, viewer, viewer, new Set([viewer]))).toBe(true);
  });

  it("refuses everyone when the graph is rooted at someone else", async () => {
    const g = await graph();
    expect(inNetwork(g, d1, d1)).toBe(false);
    expect(inNetwork(g, viewer, pk())).toBe(false);
  });

  it("refuses an empty or malformed pubkey without asking the graph", async () => {
    const g = await graph();
    for (const bad of ["", "xyz", d1.toUpperCase(), `${d1}00`]) expect(inNetwork(g, bad, viewer)).toBe(false);
  });
});

describe("filterDiscoverCards", () => {
  const card = (name: string, description?: string) => ({ bundle: { name, description } });
  const cards = [card("Rust Lovers", "Systems programming"), card("Garden Club", "Tomatoes and RUST-free tools"), card("Chess")];

  it("keeps every card (the same array) for an empty or blank query", () => {
    expect(filterDiscoverCards(cards, "")).toBe(cards);
    expect(filterDiscoverCards(cards, "   ")).toBe(cards);
  });
  it("matches substrings of the name or description, ignoring case", () => {
    expect(filterDiscoverCards(cards, "rust")).toEqual([cards[0], cards[1]]);
    expect(filterDiscoverCards(cards, "CHE")).toEqual([cards[2]]);
    expect(filterDiscoverCards(cards, "tomato")).toEqual([cards[1]]);
  });
  it("requires every term", () => {
    expect(filterDiscoverCards(cards, "rust garden")).toEqual([cards[1]]);
    expect(filterDiscoverCards(cards, "rust chess")).toEqual([]);
  });
});

describe("localInviteLink", () => {
  it("drops the host and keeps a link Concord reads the same way", () => {
    const local = localInviteLink(linkA);
    expect(local).toBe(bareA);
    expect(local).not.toContain("armada.buzz");
    const [full, bare] = [parseInviteLink(linkA), parseInviteLink(local)];
    expect(bare.linkSigner).toBe(full.linkSigner);
    expect(bare).toEqual(full);
  });
  it("keeps a bare link and leaves junk unchanged", () => {
    expect(localInviteLink(bareA)).toBe(bareA);
    expect(localInviteLink("not a link")).toBe("not a link");
  });
});

describe("outsideNetworkGraph", () => {
  const viewer = "a".repeat(64);
  const graph = { root: viewer };

  it("tags nothing while a first crawl is still filling the graph", () => {
    expect(outsideNetworkGraph("global", viewer, graph, { state: "loading" })).toBeUndefined();
    expect(outsideNetworkGraph("global", viewer, graph, { state: "restoring" })).toBeUndefined();
    expect(outsideNetworkGraph("global", viewer, graph, undefined)).toBeUndefined();
  });

  it("tags against a complete or restored graph", () => {
    expect(outsideNetworkGraph("global", viewer, graph, { state: "ready" })).toBe(graph);
    expect(outsideNetworkGraph("global", viewer, graph, { state: "loading", updatedAt: 1 })).toBe(graph);
  });

  it("tags nothing outside Global or for another account's graph", () => {
    expect(outsideNetworkGraph("network", viewer, graph, { state: "ready" })).toBeUndefined();
    expect(outsideNetworkGraph("global", "b".repeat(64), graph, { state: "ready" })).toBeUndefined();
    expect(outsideNetworkGraph("global", undefined, graph, { state: "ready" })).toBeUndefined();
  });
});
