/**
 * Share to Discover: the pure rules behind the Invites page's "Listed in
 * Discover" toggle. Which of your own links a listing may reuse, which of your
 * standing kind-3314 listings belong to a community, and who may list it.
 * No React, no I/O.
 */
import type { ConcordInviteLink } from "@applesauce/concord";
import type { DiscoverListing } from "./discover";

/** Whether an invite link still admits people: not revoked and not expired. */
export function inviteLive(invite: Pick<ConcordInviteLink, "revoked" | "expiresAt">, now: number): boolean {
  return !invite.revoked && !(invite.expiresAt !== undefined && invite.expiresAt <= now);
}

/**
 * The link a new listing reuses: one of your own live links for `cid`, minted
 * at the community's current root `epoch`, that grants no private channels.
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
  /** The links behind {@link live}, for "Unlist and revoke link". */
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
  const liveInvites = new Map<string, ConcordInviteLink>();
  for (const listing of listings) {
    const invite = bySigner.get(listing.linkSigner);
    if (!invite) continue;
    all.push(listing);
    if (inviteLive(invite, now) && (invite.epoch ?? 0) === epoch) {
      live.push(listing);
      liveInvites.set(invite.token, invite);
    }
  }
  return { all, live, liveInvites: [...liveInvites.values()] };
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
