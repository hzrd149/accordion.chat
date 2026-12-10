// Role mentions (CORD-03 §3, CORD-04 §8): a `["role", "<role_id>"]` rumor tag beside
// text naming the Role as `@` and its current name, byte for byte. Whether one counts
// is the SDK's `effectiveRoleMentions`; this module only adds what the UI shows.

import { PERM, type Role } from "@applesauce/concord";
import { effectiveRoleMentions } from "@applesauce/concord/helpers";

/** Whether a rumor carries any `role` tag worth judging. */
export function hasRoleTags(tags: readonly string[][]): boolean {
  return tags.some((tag) => tag[0] === "role");
}

/** A Role a message mentions in a way that counts. */
export interface MentionedRole {
  id: string;
  name: string;
  color?: number;
}

/**
 * The Roles a message validly mentions (CORD-04 §8), with their names and colours.
 * `tags` are the original message's; `text` is its current (possibly edited) text.
 */
export function mentionedRoles(
  text: string,
  tags: readonly string[][],
  roles: readonly Role[],
  authorMayMentionAny: boolean,
  authorBanned = false,
): MentionedRole[] {
  const ids = effectiveRoleMentions({ tags: tags.map((t) => [...t]), content: text }, roles,
    authorMayMentionAny ? PERM.MENTION_EVERYONE : 0n, { authorBanned });
  return ids.flatMap((id) => {
    const role = roles.find((r) => r.role_id === id);
    return role ? [{ id, name: role.name, ...(role.color ? { color: role.color } : {}) }] : [];
  });
}

/** Split text into plain runs and `@Name` mentions of `roles`, preferring the longest name at each position. */
export function splitRoleMentions(text: string, roles: readonly MentionedRole[]): (string | MentionedRole)[] {
  if (!roles.length) return [text];
  const byLength = [...roles].sort((a, b) => b.name.length - a.name.length);
  const out: (string | MentionedRole)[] = [];
  let plain = "";
  let i = 0;
  while (i < text.length) {
    const role = text[i] === "@" ? byLength.find((r) => text.startsWith(r.name, i + 1)) : undefined;
    if (role) {
      if (plain) out.push(plain);
      plain = "";
      out.push(role);
      i += role.name.length + 1;
    } else {
      plain += text[i];
      i += 1;
    }
  }
  if (plain) out.push(plain);
  return out;
}
