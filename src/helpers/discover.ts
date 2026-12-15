/**
 * Community Discover: pure helpers over Armada's kind-3314 "community
 * announcement" listings. A listing is a regular event signed by the sharer
 * whose content is a full invite link (secret included) and nothing else.
 * Everything a card shows comes from the bundle that link unlocks.
 *
 * Wire-compatible with Armada's `src/concord/lib/inviteDiscovery.ts`: the same
 * link regex, the same `listingAuthorized` rule, the same `k`-tagged NIP-09
 * un-listing. No React, no I/O.
 */
import type { InviteBundle } from "@applesauce/concord";
import {
  channelGroupKey,
  controlGroupKey,
  guestbookGroupKey,
  parseInviteLink,
} from "@applesauce/concord/helpers";
import type { EventTemplate, Filter, NostrEvent } from "applesauce-core/helpers";
import type { SocialGraph } from "nostr-social-graph";
import { normalizeRelayUrl } from "applesauce-core/helpers/relays";
import { nip19 } from "nostr-tools";
import { fromHex } from "./bytes";

/** Armada's community announcement kind. Concord's Timeout is also 3314, but only inside guestbook wraps. */
export const DISCOVER_LISTING_KIND = 3314;

/** NIP-09 deletion kind, used to un-list. */
const DELETION_KIND = 5;

/** Gift wrap kind: every Concord plane publishes these from its stream address. */
const WRAP_KIND = 1059;

/** Most filters a single REQ carries for activity probes; some relays (e.g. nostream) cap filters per REQ. */
export const ACTIVITY_FILTERS_PER_REQ = 10;

/** The deepest follow distance Network mode shows: you (0), follows (1), their follows (2). */
export const NETWORK_MAX_DISTANCE = 2;

/**
 * Armada's matcher: a full `https://…/invite/naddr1…#fragment` URL or a bare
 * `naddr1…#fragment`. The naddr body is bech32, the fragment base64url. A bare
 * link must start the text or follow whitespace, `<` or `(`, so an naddr inside
 * another URL (e.g. `https://njump.me/naddr1…#…`) is not an invite. An optional
 * `nostr:` prefix there stays outside the match (Concord's parser rejects it).
 */
const INVITE_URL_RE =
  /(?:https?:\/\/[^\s]+?\/invite\/naddr1[0-9a-z]+#[A-Za-z0-9_-]+)|(?:(?<=(?:^|[\s<(])(?:nostr:)?)naddr1[0-9a-z]+#[A-Za-z0-9_-]+)/gi;

const HEX32_RE = /^[0-9a-f]{64}$/;

/** An invite link found in free text, with its link-signer (the bundle author). */
export interface ExtractedInviteLink {
  link: string;
  linkSigner: string;
}

/** Every secret-carrying invite link in `content` that Concord can parse, with its offset. */
export function findInviteLinks(content: string): (ExtractedInviteLink & { index: number })[] {
  const found: (ExtractedInviteLink & { index: number })[] = [];
  for (const match of content.matchAll(INVITE_URL_RE)) {
    try {
      const { linkSigner } = parseInviteLink(match[0]);
      found.push({ link: match[0], linkSigner, index: match.index });
    } catch {
      // Not a readable link; try the next match.
    }
  }
  return found;
}

/** The first secret-carrying invite link in `content` that Concord can parse. */
export function extractInviteLink(content: string): ExtractedInviteLink | null {
  const [first] = findInviteLinks(content);
  return first ? { link: first.link, linkSigner: first.linkSigner } : null;
}

/** One kind-3314 listing: the newest standing copy of a link by one sharer. */
export interface DiscoverListing {
  event: NostrEvent;
  link: string;
  linkSigner: string;
  /** Ids of the same sharer's older standing copies of this link; un-listing must delete them all. */
  copies: string[];
}

/** A kind-3314 event as a listing, or null when it carries no valid invite link. */
export function listingFromEvent(event: NostrEvent): DiscoverListing | null {
  if (event.kind !== DISCOVER_LISTING_KIND || !event.content) return null;
  const found = extractInviteLink(event.content);
  return found ? { event, link: found.link, linkSigner: found.linkSigner, copies: [] } : null;
}

/** The fold key of a listing: one per link per sharer. */
export function listingKey(listing: Pick<DiscoverListing, "event" | "linkSigner">): string {
  return `${listing.linkSigner}:${listing.event.pubkey}`;
}

/**
 * Fold 3314 listings and kind-5 deletions into standing listings, newest first.
 * A deletion counts only when signed by the listing's author (NIP-09). The
 * newest copy per link and sharer stands; older copies' ids go to `copies`.
 *
 * Armada folds per link alone. Folding per link and sharer instead means a
 * stranger re-posting a link cannot bury the owner's listing under an
 * unauthorised newer copy; `pickListings` still shows one card per community.
 */
export function foldListings(events: Iterable<NostrEvent>): DiscoverListing[] {
  const listings = new Map<string, NostrEvent>();
  const deletions: NostrEvent[] = [];
  for (const event of events) {
    if (event.kind === DISCOVER_LISTING_KIND) listings.set(event.id, event);
    else if (event.kind === DELETION_KIND) deletions.push(event);
  }
  const deleted = new Set<string>();
  for (const deletion of deletions) {
    for (const [name, id] of deletion.tags) {
      if (name === "e" && listings.get(id)?.pubkey === deletion.pubkey) deleted.add(id);
    }
  }
  const standing = new Map<string, DiscoverListing>();
  const newestFirst = [...listings.values()].sort((a, b) => b.created_at - a.created_at || a.id.localeCompare(b.id));
  for (const event of newestFirst) {
    if (deleted.has(event.id)) continue;
    const listing = listingFromEvent(event);
    if (!listing) continue;
    const key = listingKey(listing);
    const held = standing.get(key);
    if (held) held.copies.push(event.id);
    else standing.set(key, listing);
  }
  for (const listing of standing.values()) listing.copies.sort();
  return [...standing.values()];
}

/** Every listing id a standing listing stands for: its own and its copies'. */
export function listingIds(listing: Pick<DiscoverListing, "event" | "copies">): string[] {
  return [listing.event.id, ...listing.copies];
}

/** The hex pubkey of the link's creator as the bundle names it (npub or hex), if readable. */
export function creatorPubkey(bundle: Pick<InviteBundle, "creator_npub">): string | undefined {
  const creator = bundle.creator_npub;
  if (!creator) return undefined;
  if (HEX32_RE.test(creator)) return creator;
  try {
    const decoded = nip19.decode(creator);
    return decoded.type === "npub" ? decoded.data : undefined;
  } catch {
    return undefined;
  }
}

/** Whether `sharer` may list this link: the community's owner, or the link's creator (Armada's rule). */
export function listingAuthorized(bundle: Pick<InviteBundle, "owner" | "creator_npub">, sharer: string): boolean {
  return sharerRank(bundle, sharer) !== undefined;
}

/**
 * How senior the sharer is: 0 the owner, 2 the link's creator, undefined when
 * not authorised. Rank 1 (staff) needs the community's roles, which a bundle lacks.
 */
export function sharerRank(bundle: Pick<InviteBundle, "owner" | "creator_npub">, sharer: string): 0 | 2 | undefined {
  if (sharer === bundle.owner) return 0;
  if (creatorPubkey(bundle) === sharer) return 2;
  return undefined;
}

/** What a resolved, authorised listing reports, so one card stands per community. */
export interface ListingStanding {
  communityId: string;
  /** The bundle's `root_epoch`. */
  epoch: number;
  /** See {@link sharerRank}. */
  sharerRank: number;
}

/**
 * Keep one listing per community: the most senior sharer, then the newest
 * epoch, then the newest listing, then the lowest event id. Rank comes first
 * because anyone may copy the public `owner` from a bundle into a link they
 * mint themselves with a forged `root_epoch`; an epoch must never let such a
 * listing beat the owner's own.
 *
 * `standingOf` returns the entry's standing once its bundle is resolved and the
 * sharer is authorised, `null` when it is resolved but unauthorised, invalid or
 * otherwise not to be shown (dropped), and `undefined` while it is still
 * resolving (kept and not judged). Input order is preserved.
 *
 * Callers keying cards or per-card standing records must use
 * {@link listingKey} (`linkSigner:sharer`), not `linkSigner`: one link can have
 * several sharers, each with their own standing.
 */
export function pickListings<T extends Pick<DiscoverListing, "event">>(
  entries: readonly T[],
  standingOf: (entry: T) => ListingStanding | null | undefined,
): T[] {
  type Ranked = { entry: T; standing: ListingStanding };
  const best = new Map<string, Ranked>();
  const outranks = (a: Ranked, b: Ranked) => {
    if (a.standing.sharerRank !== b.standing.sharerRank) return a.standing.sharerRank < b.standing.sharerRank;
    if (a.standing.epoch !== b.standing.epoch) return a.standing.epoch > b.standing.epoch;
    if (a.entry.event.created_at !== b.entry.event.created_at)
      return a.entry.event.created_at > b.entry.event.created_at;
    return a.entry.event.id < b.entry.event.id;
  };
  const standings = new Map<T, ListingStanding | null | undefined>();
  for (const entry of entries) {
    const standing = standingOf(entry);
    standings.set(entry, standing);
    if (!standing) continue;
    const candidate = { entry, standing };
    const held = best.get(standing.communityId);
    if (!held || outranks(candidate, held)) best.set(standing.communityId, candidate);
  }
  return entries.filter((entry) => {
    const standing = standings.get(entry);
    if (standing === undefined) return true;
    if (standing === null) return false;
    return best.get(standing.communityId)?.entry === entry;
  });
}

/**
 * The standing of a resolved listing for {@link pickListings}: `null` when the
 * sharer may not list this link, else its community, epoch and sharer rank.
 */
export function listingStanding(
  bundle: Pick<InviteBundle, "owner" | "creator_npub" | "community_id" | "root_epoch">,
  sharer: string,
): ListingStanding | null {
  const rank = sharerRank(bundle, sharer);
  if (rank === undefined) return null;
  return { communityId: bundle.community_id, epoch: bundle.root_epoch, sharerRank: rank };
}

/** The "share to Discover" listing; null unless `link` is exactly one readable invite link. */
export function buildListing(link: string, createdAt = Math.floor(Date.now() / 1000)): EventTemplate | null {
  const trimmed = link.trim();
  if (extractInviteLink(trimmed)?.link !== trimmed) return null;
  return { kind: DISCOVER_LISTING_KIND, content: trimmed, tags: [], created_at: createdAt };
}

/** The NIP-09 un-listing, always `k`-tagged since readers query deletions by `#k`; null for no ids. */
export function buildListingDeletion(
  ids: readonly string[],
  createdAt = Math.floor(Date.now() / 1000),
): EventTemplate | null {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return null;
  return {
    kind: DELETION_KIND,
    content: "",
    tags: [...unique.map((id) => ["e", id]), ["k", String(DISCOVER_LISTING_KIND)]],
    created_at: createdAt,
  };
}

/**
 * The stream addresses a community publishes wraps from, as far as its bundle
 * reveals: guestbook, control, each private channel the bundle grants, and each
 * known public channel. Malformed entries are skipped; a bundle with an
 * unreadable root or id yields none. `guestbook: false` leaves the guestbook
 * out: any link holder can write there.
 */
export function streamAuthors(
  bundle: Pick<InviteBundle, "community_id" | "community_root" | "root_epoch" | "control_pk" | "channels">,
  publicChannelIds: Iterable<string> = [],
  { guestbook = true }: { guestbook?: boolean } = {},
): string[] {
  const { community_id, community_root, root_epoch } = bundle;
  if (!HEX32_RE.test(community_id) || !HEX32_RE.test(community_root)) return [];
  if (!Number.isSafeInteger(root_epoch) || root_epoch < 0) return [];
  const root = fromHex(community_root);
  const cid = fromHex(community_id);
  const authors = new Set<string>();
  const add = (derive: () => string) => {
    try {
      authors.add(derive());
    } catch {
      // A malformed entry derives nothing.
    }
  };
  if (guestbook) add(() => guestbookGroupKey(root, cid, root_epoch).pk);
  add(() =>
    typeof bundle.control_pk === "string" && HEX32_RE.test(bundle.control_pk)
      ? bundle.control_pk
      : controlGroupKey(root, cid, root_epoch).pk,
  );
  for (const channel of Array.isArray(bundle.channels) ? bundle.channels : []) {
    const { id, key, epoch } = (channel ?? {}) as Partial<{ id: unknown; key: unknown; epoch: unknown }>;
    if (typeof id !== "string" || !HEX32_RE.test(id) || typeof key !== "string" || !HEX32_RE.test(key)) continue;
    if (typeof epoch !== "number" || !Number.isSafeInteger(epoch) || epoch < 0) continue;
    add(() => channelGroupKey(fromHex(key), fromHex(id), epoch).pk);
  }
  for (const id of publicChannelIds) {
    if (typeof id !== "string" || !HEX32_RE.test(id)) continue;
    add(() => channelGroupKey(root, fromHex(id), root_epoch).pk);
  }
  return [...authors];
}

/** One community to probe for its last activity. */
export interface ActivityTarget {
  cid: string;
  /** Relays to probe, already filtered by the caller. */
  relays: readonly string[];
  /** Its stream addresses ({@link streamAuthors}). */
  authors: readonly string[];
}

/** One REQ: up to {@link ACTIVITY_FILTERS_PER_REQ} last-wrap filters on one relay. */
export interface ActivityBatch {
  relay: string;
  cids: string[];
  filters: Filter[];
}

/**
 * Group activity probes per relay and chunk them into REQs. Each community gets
 * one `{ kinds: [1059], authors, until: now, limit: 1 }` filter on each of its
 * (normalised) relays, so communities sharing any relay share its REQs; the
 * caller takes the newest answer across relays ({@link activityByCommunity}).
 * Targets without relays or authors are skipped, and a repeated cid keeps only
 * its first probeable target.
 */
export function activityBatches(targets: readonly ActivityTarget[], now: number): ActivityBatch[] {
  const groups = new Map<string, ActivityTarget[]>();
  const seen = new Set<string>();
  for (const target of targets) {
    if (seen.has(target.cid)) continue;
    const relays = normalizedRelays(target.relays);
    if (relays.length === 0 || target.authors.length === 0) continue;
    seen.add(target.cid);
    for (const relay of relays) {
      const group = groups.get(relay) ?? [];
      group.push(target);
      groups.set(relay, group);
    }
  }
  const batches: ActivityBatch[] = [];
  for (const [relay, grouped] of groups) {
    for (const part of chunk(grouped, ACTIVITY_FILTERS_PER_REQ)) {
      batches.push({
        relay,
        cids: part.map((t) => t.cid),
        filters: part.map((t) => ({ kinds: [WRAP_KIND], authors: [...new Set(t.authors)], until: now, limit: 1 })),
      });
    }
  }
  return batches;
}

/** A relay list normalised, deduplicated and sorted; unparseable URLs are dropped. */
function normalizedRelays(relays: readonly string[]): string[] {
  const out = new Set<string>();
  for (const relay of relays) {
    try {
      out.add(normalizeRelayUrl(relay));
    } catch {
      // Not a relay URL.
    }
  }
  return [...out].sort();
}

/**
 * The newest wrap time per community. Events dated after `now` are ignored:
 * any link holder can forge a future-dated guestbook wrap.
 */
export function activityByCommunity(
  targets: readonly ActivityTarget[],
  events: Iterable<Pick<NostrEvent, "kind" | "pubkey" | "created_at">>,
  now: number,
): Map<string, number> {
  const cidsByAuthor = new Map<string, string[]>();
  for (const target of targets) {
    for (const author of target.authors) {
      const cids = cidsByAuthor.get(author) ?? [];
      if (!cids.includes(target.cid)) cids.push(target.cid);
      cidsByAuthor.set(author, cids);
    }
  }
  const newest = new Map<string, number>();
  for (const event of events) {
    if (event.kind !== WRAP_KIND || event.created_at > now) continue;
    for (const cid of cidsByAuthor.get(event.pubkey) ?? []) {
      if (event.created_at > (newest.get(cid) ?? -Infinity)) newest.set(cid, event.created_at);
    }
  }
  return newest;
}

/** A compact age for card signals: `5m`, `3h`, `12d`. Under a minute reads as `1m`. */
export function formatAge(seconds: number): string {
  if (seconds < 3_600) return `${Math.max(1, Math.floor(seconds / 60))}m`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3_600)}h`;
  return `${Math.floor(seconds / 86_400)}d`;
}

/** Split `list` into runs of at most `size`. */
export function chunk<T>(list: readonly T[], size: number): T[][] {
  if (!(size >= 1)) throw new RangeError("chunk size must be at least 1");
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

/**
 * Whether `pubkey` is in the viewer's network: the viewer, or within
 * {@link NETWORK_MAX_DISTANCE} follows and not muted by the viewer. A mute
 * removes only that pubkey, not the people it follows. The viewer always
 * passes, even if listed in their own mute list. False when the graph is
 * rooted at someone else or `pubkey` is not a lowercase 64-hex key (the graph
 * throws on some inputs and interns every key it is asked about).
 *
 * Distances must have been recalculated after the graph last changed. Pass
 * `muted` when testing many pubkeys, since `getMutedByUser` builds a new set on
 * each call.
 */
export function inNetwork(
  graph: Pick<SocialGraph, "getFollowDistance" | "getMutedByUser" | "getRoot">,
  pubkey: string,
  viewer: string,
  muted?: ReadonlySet<string>,
): boolean {
  if (graph.getRoot() !== viewer) return false;
  if (pubkey === viewer) return true;
  if (!HEX32_RE.test(pubkey)) return false;
  if (graph.getFollowDistance(pubkey) > NETWORK_MAX_DISTANCE) return false;
  return !(muted ?? graph.getMutedByUser(viewer)).has(pubkey);
}

/**
 * The graph Global cards test sharers against for their "Outside your network"
 * tag, or undefined while no tag should show: outside Global scope, while the
 * graph is rooted at someone else, and while it is incomplete. A first crawl
 * publishes a graph that fills batch by batch, so it counts as complete only
 * once its status is `ready` or a restored snapshot dates it (`updatedAt`);
 * tagging earlier would flag nearly every card.
 */
export function outsideNetworkGraph<G extends { root: string }>(
  scope: "network" | "global",
  viewer: string | undefined,
  graph: G | undefined,
  status: { state: string; updatedAt?: number } | undefined,
): G | undefined {
  if (scope !== "global" || !viewer || !graph || graph.root !== viewer || !status) return undefined;
  return status.state === "ready" || status.updatedAt !== undefined ? graph : undefined;
}

/**
 * Discover's client-side search: cards whose bundle name or description
 * contains every whitespace-separated term of `query`, case-insensitively.
 * An empty query keeps every card (and the same array).
 */
export function filterDiscoverCards<T extends { bundle: Pick<InviteBundle, "name" | "description"> }>(
  cards: readonly T[],
  query: string,
): readonly T[] {
  const terms = query.toLocaleLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return cards;
  return cards.filter(({ bundle }) => {
    const text = `${bundle.name ?? ""}\n${bundle.description ?? ""}`.toLocaleLowerCase();
    return terms.every((term) => text.includes(term));
  });
}

const BARE_INVITE_TAIL_RE = /naddr1[0-9a-z]+#[A-Za-z0-9_-]+$/i;

/**
 * A listed link without its host: the bare `naddr1…#fragment` Concord parses
 * the same way, so the local Join flow never shows or dials the host a
 * stranger posted it with. Returns `link` unchanged when it has no such tail.
 */
export function localInviteLink(link: string): string {
  return BARE_INVITE_TAIL_RE.exec(link)?.[0] ?? link;
}
