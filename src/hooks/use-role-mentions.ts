import { useMemo } from "react";
import { use$ } from "applesauce-react/hooks";
import { PERM, type ConcordCommunity } from "@applesauce/concord";
import { hasRoleTags, mentionedRoles, type MentionedRole } from "../helpers/role-mentions";
import type { RoleMentionContext } from "../chat/mentions";

const NONE: MentionedRole[] = [];

/**
 * The Roles a message validly mentions (CORD-04 §8). `source` is the original rumor:
 * its tags name the Roles and its author decides whether non-mentionable ones count.
 * Edits carry no role tags, so `text` may be the edited text over the original's tags.
 */
export function useRoleMentions(
  community: ConcordCommunity | undefined,
  source: { pubkey: string; tags: string[][] } | undefined,
  text: string,
): MentionedRole[] {
  const tagged = source !== undefined && hasRoleTags(source.tags);
  const live = tagged ? community : undefined;
  // Verified standing Roles only; `roles$` is display state.
  const roles = use$(live?.standingRoles$);
  const banlist = use$(live?.banlist$);
  // Re-judged whenever the roster changes. `admin.hasPerm` is the verified predicate (it handles
  // the owner and suspended authority); `standingOf().permissions` is display state and can
  // keep a bit the author no longer verifiably holds.
  const grants = use$(live?.grants$);
  return useMemo(() => {
    if (!tagged || !live || !roles || !source || !banlist) return NONE;
    const any = live.admin.hasPerm(source.pubkey, PERM.MENTION_EVERYONE);
    const found = mentionedRoles(text, source.tags, roles, any, banlist.has(source.pubkey));
    return found.length ? found : NONE;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- grants only signals a roster change
  }, [tagged, live, roles, grants, banlist, source, text]);
}

const NO_GRANTS = new Map<string, string[]>();

/** The reader context for counting mentions of `pubkey`, once roles and bans are known. */
export function useRoleMentionContext(community: ConcordCommunity | undefined, pubkey: string): RoleMentionContext | undefined {
  const roles = use$(community?.standingRoles$);
  const grants = use$(community?.grants$) ?? NO_GRANTS;
  const banlist = use$(community?.banlist$);
  return useMemo(() => {
    if (!community || !roles || !banlist) return undefined;
    const held = new Set(grants.get(pubkey) ?? []);
    const myRoles = new Set(roles.filter((r) => held.has(r.role_id)).map((r) => r.role_id));
    const verdicts = new Map<string, boolean>();
    const mayMentionAny = (author: string) => {
      let ok = verdicts.get(author);
      if (ok === undefined) verdicts.set(author, ok = community.admin.hasPerm(author, PERM.MENTION_EVERYONE));
      return ok;
    };
    return { roles, myRoles, banned: banlist, mayMentionAny };
  }, [community, roles, grants, banlist, pubkey]);
}
