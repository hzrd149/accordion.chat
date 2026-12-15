import { describe, expect, it } from "vitest";
import type { ConcordInviteLink } from "@applesauce/concord";
import { buildInviteLink, newInviteToken } from "@applesauce/concord/helpers";
import type { NostrEvent } from "applesauce-core/helpers";
import { generateSecretKey, getPublicKey } from "nostr-tools";
import { buildListing, buildListingDeletion, foldListings } from "./discover";
import { communityListings, discoverShareAccess, inviteLive, pickDiscoverLink } from "./discover-share";

const NOW = 1_800_000_000;
const CID = "c".repeat(64);
const OTHER = "d".repeat(64);
const ME = getPublicKey(generateSecretKey());

let n = 0;
function invite(extra: Partial<ConcordInviteLink> = {}): ConcordInviteLink {
  const signerPubkey = getPublicKey(generateSecretKey());
  return {
    token: (++n).toString(16).padStart(32, "0"),
    signerSk: "00",
    signerPubkey,
    communityId: CID,
    url: buildInviteLink("https://example.test", signerPubkey, newInviteToken(), ["wss://relay.test"]),
    createdAt: NOW - 1000 + n,
    epoch: 2,
    revoked: false,
    ...extra,
  };
}

let e = 0;
const listingEvent = (link: string, created_at = NOW - 100): NostrEvent =>
  ({ ...buildListing(link, created_at)!, id: (++e).toString(16).padStart(64, "0"), pubkey: ME, sig: "00" });

describe("inviteLive", () => {
  it("rejects revoked and expired links", () => {
    expect(inviteLive({ revoked: false }, NOW)).toBe(true);
    expect(inviteLive({ revoked: true }, NOW)).toBe(false);
    expect(inviteLive({ revoked: false, expiresAt: NOW }, NOW)).toBe(false);
    expect(inviteLive({ revoked: false, expiresAt: NOW + 1 }, NOW)).toBe(true);
  });
});

describe("pickDiscoverLink", () => {
  it("reuses only live, current-epoch, channel-less links of this community", () => {
    const candidates = [
      invite({ revoked: true }),
      invite({ expiresAt: NOW - 1 }),
      invite({ channels: ["e".repeat(64)] }),
      invite({ epoch: 1 }),
      invite({ communityId: OTHER }),
    ];
    expect(pickDiscoverLink(candidates, CID, 2, NOW)).toBeUndefined();
    const ok = invite({ channels: [] });
    expect(pickDiscoverLink([...candidates, ok], CID, 2, NOW)).toBe(ok);
  });

  it("treats a missing epoch as 0", () => {
    const legacy = invite({ epoch: undefined });
    expect(pickDiscoverLink([legacy], CID, 0, NOW)).toBe(legacy);
    expect(pickDiscoverLink([legacy], CID, 2, NOW)).toBeUndefined();
  });

  it("prefers links that never expire, then the newest", () => {
    const expiring = invite({ expiresAt: NOW + 3600, createdAt: NOW - 1 });
    const older = invite({ createdAt: NOW - 500 });
    const newer = invite({ createdAt: NOW - 50 });
    expect(pickDiscoverLink([expiring, older, newer], CID, 2, NOW)).toBe(newer);
    expect(pickDiscoverLink([expiring], CID, 2, NOW)).toBe(expiring);
  });
});

describe("communityListings", () => {
  it("matches standing listings to your links by link signer", () => {
    const live = invite();
    const revoked = invite({ revoked: true });
    const elsewhere = invite({ communityId: OTHER });
    const stranger = invite();
    const listings = foldListings([
      listingEvent(live.url, NOW - 300),
      listingEvent(live.url, NOW - 200),
      listingEvent(revoked.url),
      listingEvent(elsewhere.url),
      listingEvent(stranger.url),
    ]);
    const mine = communityListings(listings, [live, revoked, elsewhere], CID, 2, NOW);
    expect(mine.all.map((l) => l.linkSigner).sort()).toEqual([live.signerPubkey, revoked.signerPubkey].sort());
    expect(mine.live.map((l) => l.linkSigner)).toEqual([live.signerPubkey]);
    expect(mine.live[0].copies).toHaveLength(1);
    expect(mine.liveInvites).toEqual([live]);
  });

  it("does not count a link from an older epoch as live", () => {
    const stale = invite({ epoch: 1 });
    const mine = communityListings(foldListings([listingEvent(stale.url)]), [stale], CID, 2, NOW);
    expect(mine.all).toHaveLength(1);
    expect(mine.live).toHaveLength(0);
  });

  it("honours your deletions", () => {
    const link = invite();
    const listed = listingEvent(link.url);
    const deletion = { ...buildListingDeletion([listed.id], NOW)!, id: "f".repeat(64), pubkey: ME, sig: "00" };
    expect(communityListings(foldListings([listed, deletion]), [link], CID, 2, NOW).all).toHaveLength(0);
  });
});

describe("discoverShareAccess", () => {
  const base = { isOwner: false, manageRoles: false, createInvite: false, dissolved: false, preview: false, listed: false };

  it("lets the owner list", () => {
    expect(discoverShareAccess({ ...base, isOwner: true })).toEqual({ visible: true, canList: true });
  });

  it("lets MANAGE_ROLES holders list only with CREATE_INVITE", () => {
    expect(discoverShareAccess({ ...base, manageRoles: true, createInvite: true })).toEqual({ visible: true, canList: true });
    expect(discoverShareAccess({ ...base, manageRoles: true })).toEqual({ visible: false, canList: false });
    expect(discoverShareAccess({ ...base, createInvite: true })).toEqual({ visible: false, canList: false });
  });

  it("keeps the toggle for someone who must still unlist", () => {
    expect(discoverShareAccess({ ...base, listed: true })).toEqual({ visible: true, canList: false });
  });

  it("hides it for dissolved communities and previews", () => {
    expect(discoverShareAccess({ ...base, isOwner: true, dissolved: true }).visible).toBe(false);
    expect(discoverShareAccess({ ...base, isOwner: true, preview: true }).visible).toBe(false);
    expect(discoverShareAccess({ ...base, listed: true, preview: true }).visible).toBe(false);
  });
});

describe("listing events", () => {
  it("builds the Armada shapes", () => {
    const link = invite().url;
    expect(buildListing(link, NOW)).toEqual({ kind: 3314, content: link, tags: [], created_at: NOW });
    expect(buildListingDeletion(["a", "b", "a"], NOW)).toEqual({
      kind: 5, content: "", tags: [["e", "a"], ["e", "b"], ["k", "3314"]], created_at: NOW,
    });
  });
});
