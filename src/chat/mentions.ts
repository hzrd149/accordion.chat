// Shared mention detection over the SDK's `attentionReasons`: whether a chat message
// mentions the reader by a `nostr:` profile link in its current text, or by a Role
// mention that counts under CORD-04 §8 for a Role they hold.

import { PERM, type Role } from "@applesauce/concord";
import { attentionReasons } from "@applesauce/concord/helpers";
import { hasRoleTags } from "../helpers/role-mentions";

/** The reader context `attentionReasons` needs (CORD-04 §8 for roles); see `useRoleMentionContext`. */
export interface RoleMentionContext {
  /** The community's verified standing Roles (`community.standingRoles$`). */
  roles: readonly Role[];
  /** The standing Roles the current user holds. */
  myRoles: ReadonlySet<string>;
  banned: ReadonlySet<string>;
  /** Whether an author verifiably holds MENTION_EVERYONE (`admin.hasPerm`). */
  mayMentionAny: (author: string) => boolean;
}

const NONE: ReadonlySet<string> = new Set();
/** Before roles and bans load, only direct profile links count. */
const NO_ROLES: RoleMentionContext = { roles: [], myRoles: NONE, banned: NONE, mayMentionAny: () => false };

/**
 * Whether a message mentions `pubkey`. Only the `mention` and `role` reasons count here;
 * replies and thread activity don't. `content` is the current (possibly edited) text and
 * `tags` the original rumor's.
 */
export function mentionsMe(
  message: { author: string; content: string; tags?: string[][]; kind?: number },
  pubkey: string,
  ctx: RoleMentionContext = NO_ROLES,
): boolean {
  if (!pubkey) return false;
  const tags = message.tags ?? [];
  const reasons = attentionReasons({ kind: message.kind ?? 9, pubkey: message.author, tags }, message.content, {
    me: pubkey,
    heldRoles: ctx.myRoles,
    roles: ctx.roles,
    // Only Role mentions read the author's permissions; skip the lookup otherwise.
    authorPermissions: hasRoleTags(tags) && ctx.mayMentionAny(message.author) ? PERM.MENTION_EVERYONE : 0n,
    authorBanned: ctx.banned.has(message.author),
    threads: NONE,
  });
  return reasons.includes("mention") || reasons.includes("role");
}
