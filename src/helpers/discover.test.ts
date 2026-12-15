import { describe, expect, it } from "vitest";
import type { InviteBundle } from "@applesauce/concord";
import {
  STOCK_RELAYS,
  buildInviteLink,
  channelGroupKey,
  controlGroupKey,
  guestbookGroupKey,
  newInviteToken,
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
  foldListings,
  inNetwork,
  listingAuthorized,
  listingFromEvent,
  listingIds,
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

  it("finds the link inside surrounding text", () => {
    expect(extractInviteLink(`Join us! ${linkB} see you there`)).toEqual({ link: linkB, linkSigner: signerB });
  });

  it("takes the first valid link", () => {
    const broken = `naddr1qqqqqq#${"A".repeat(10)}`;
    expect(extractInviteLink(`${broken} ${linkB} ${linkA}`)?.link).toBe(linkB);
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
  const pick = (entries: Pick<DiscoverListing, "event">[], standings: (ListingStanding | undefined)[]) =>
    pickListings(entries, (e) => standings[entries.indexOf(e)]);

  it("prefers the newer epoch", () => {
    const [a, b] = [entry(20), entry(10)];
    expect(pick([a, b], [
      { communityId: "c", epoch: 1, sharerRank: 0 },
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

  it("keeps unresolved entries and one per community, in order", () => {
    const [a, b, c, d] = [entry(10), entry(20), entry(30), entry(40)];
    expect(pick([a, b, c, d], [
      undefined,
      { communityId: "x", epoch: 0, sharerRank: 0 },
      { communityId: "y", epoch: 0, sharerRank: 0 },
      undefined,
    ])).toEqual([a, b, c, d]);
  });
});

describe("buildListing and buildListingDeletion", () => {
  it("builds the listing shape", () => {
    expect(buildListing(` ${linkA}\n`, 100)).toEqual({ kind: 3314, content: linkA, tags: [], created_at: 100 });
  });

  it("returns null for an invalid link", () => {
    expect(buildListing("https://example.com/invite/naddr1abc#xyz")).toBeNull();
    expect(buildListing(`see ${linkA}`)).toBeNull();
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

  it("emits one until/limit:1 filter per community", () => {
    expect(activityBatches([target("c1")], now)).toEqual([
      {
        relays: ["wss://a.example", "wss://b.example"],
        cids: ["c1"],
        filters: [{ kinds: [1059], authors: ["c1-pk"], until: now, limit: 1 }],
      },
    ]);
  });

  it("chunks to 16 filters per REQ", () => {
    const targets = Array.from({ length: 33 }, (_, i) => target(`c${i}`));
    expect(activityBatches(targets, now).map((b) => b.filters.length)).toEqual([16, 16, 1]);
  });

  it("groups by relay set regardless of order", () => {
    const batches = activityBatches(
      [target("c1"), target("c2", ["wss://z.example"]), target("c3", [...relaysX].reverse()), target("c4", [])],
      now,
    );
    expect(batches.map((b) => b.cids)).toEqual([["c1", "c3"], ["c2"]]);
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

  it("yields nothing for an unreadable root", () => {
    expect(streamAuthors({ ...bundle, community_root: "xyz" })).toEqual([]);
  });
});

describe("chunk", () => {
  it("splits into runs", () => {
    expect(chunk([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
    expect(chunk([], 3)).toEqual([]);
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
});
