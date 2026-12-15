/**
 * Share to Discover: the pure rules behind the Invites page's "Listed in
 * Discover" toggle. Which of your own links a listing may reuse, which of your
 * standing kind-3314 listings belong to a community, and who may list it.
 * No React, no I/O.
 */
import type { ConcordInviteLink, InviteManagerStatus } from "@applesauce/concord";
import type { DiscoverListing } from "./discover";

/** The label of links minted for Discover; only these are reused for, or revoked with, a listing. */
export const DISCOVER_LABEL = "Discover";

/** Whether an invite link still admits people: not revoked and not expired. */
export function inviteLive(invite: Pick<ConcordInviteLink, "revoked" | "expiresAt">, now: number): boolean {
  return !invite.revoked && !(invite.expiresAt !== undefined && invite.expiresAt <= now);
}

/**
 * The link a new listing reuses: one of your own live links for `cid` labelled
 * {@link DISCOVER_LABEL}, minted at the community's current root `epoch`, that
 * grants no private channels. Links made for anything else are never published.
 * Links that never expire come first, then the newest. Undefined when none
 * qualifies, so the caller mints a fresh channel-less link.
 */
export function pickDiscoverLink(
  invites: readonly ConcordInviteLink[],
  cid: string,
  epoch: number,
  now: number,
): ConcordInviteLink | undefined {
  return invites
    .filter((invite) =>
      invite.communityId === cid &&
      invite.label === DISCOVER_LABEL &&
      inviteLive(invite, now) &&
      (invite.epoch ?? 0) === epoch &&
      !(invite.channels?.length))
    .sort((a, b) =>
      Number(a.expiresAt !== undefined) - Number(b.expiresAt !== undefined) ||
      b.createdAt - a.createdAt ||
      a.token.localeCompare(b.token))[0];
}

/** Your standing listings of one community, matched to your own links by link signer. */
export interface CommunityListings {
  /** Every standing listing of any of your links for the community, live or not: unlisting deletes them all. */
  all: DiscoverListing[];
  /** Those whose link still admits people at the current epoch: the community is listed while any exist. */
  live: DiscoverListing[];
  /** Those whose link is dead (revoked, expired or from an older epoch): safe to delete at any time. */
  stale: DiscoverListing[];
  /** The Discover-labelled links behind {@link live}, for "Unlist and revoke link". */
  liveInvites: ConcordInviteLink[];
}

/**
 * Match your standing listings to your own invite links for `cid` by the link
 * signer (the bundle's author), so no bundle needs fetching. A listing of a
 * link you did not mint is not yours to judge and is left out.
 */
export function communityListings(
  listings: readonly DiscoverListing[],
  invites: readonly ConcordInviteLink[],
  cid: string,
  epoch: number,
  now: number,
): CommunityListings {
  const bySigner = new Map<string, ConcordInviteLink>();
  for (const invite of invites) if (invite.communityId === cid) bySigner.set(invite.signerPubkey, invite);
  const all: DiscoverListing[] = [];
  const live: DiscoverListing[] = [];
  const stale: DiscoverListing[] = [];
  const liveInvites = new Map<string, ConcordInviteLink>();
  for (const listing of listings) {
    const invite = bySigner.get(listing.linkSigner);
    if (!invite) continue;
    all.push(listing);
    if (inviteLive(invite, now) && (invite.epoch ?? 0) === epoch) {
      live.push(listing);
      if (invite.label === DISCOVER_LABEL) liveInvites.set(invite.token, invite);
    } else {
      stale.push(listing);
    }
  }
  return { all, live, stale, liveInvites: [...liveInvites.values()] };
}

/** What the viewer may do with the "Listed in Discover" toggle. */
export interface DiscoverShareAccess {
  /** Show the toggle at all. */
  visible: boolean;
  /** May list: reuse or mint a link and publish it. */
  canList: boolean;
}

/**
 * Armada's rule: the owner, or a member holding MANAGE_ROLES, may list; reusing
 * or minting the link also needs CREATE_INVITE (the owner always has it).
 * Hidden for dissolved communities and previews. Someone who already has a
 * listing of their own still sees the toggle, so they can always unlist.
 */
export function discoverShareAccess(input: {
  isOwner: boolean;
  manageRoles: boolean;
  createInvite: boolean;
  dissolved: boolean;
  preview: boolean;
  /** Whether the viewer has any standing listing of their own links for this community. */
  listed: boolean;
}): DiscoverShareAccess {
  if (input.dissolved || input.preview) return { visible: false, canList: false };
  const canList = input.isOwner || (input.manageRoles && input.createInvite);
  return { visible: canList || input.listed, canList };
}

/**
 * Whether the Invite List is known well enough to pick or mint a link: no
 * refresh or decryption failure, and either the list event is decrypted or a
 * relay read finished without finding one. The SDK has no "loaded" signal:
 * `event$` stays undefined both while reading and when no list exists, so the
 * caller supplies `readDone` from its own `refresh()`.
 */
export function inviteListReady(input: {
  status: InviteManagerStatus | undefined;
  /** The current Invite List event, if one is held. */
  list: { unlocked: boolean } | undefined;
  /** A relay read of the list has completed since the page opened. */
  readDone: boolean;
}): boolean {
  if (input.status?.refreshError !== undefined || input.status?.unlockError) return false;
  return input.list ? input.list.unlocked : input.readDone;
}

/** Whether a hostname is loopback, private, link-local or local-only, so a link on it opens nowhere for strangers. */
export function isPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!host.includes(".") && !host.includes(":")) return true; // localhost, single-label LAN names
  if (/\.(local|localhost|internal|lan|home\.arpa)$/.test(host)) return true;
  const v4 = host.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b < 128) ||
      (a === 169 && b === 254) || (a === 172 && b >= 16 && b < 32) || (a === 192 && b === 168);
  }
  if (host.includes(":")) {
    return host === "::" || host === "::1" || /^f[cd]/.test(host) || /^fe[89ab]/.test(host) ||
      /^::ffff:/.test(host);
  }
  return false;
}

/**
 * The origin a published listing's link uses: the chosen invite host when it is
 * a public https origin, else `fallback` (a public preset), so a listing never
 * points strangers at a loopback, LAN or plain-http host.
 */
export function publicInviteBase(base: string, fallback: string): string {
  try {
    const url = new URL(base);
    if (url.protocol === "https:" && !isPrivateHost(url.hostname)) return base;
  } catch {
    // Not a URL.
  }
  return fallback;
}
