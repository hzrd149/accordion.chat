import { useMemo } from "react";
import { use$ } from "applesauce-react/hooks";
import { castUser, Profile } from "applesauce-common/casts";
import { castEventStream } from "applesauce-common/observable";
import { eventStore } from "../nostr";
import type { ConcordCommunity } from "@applesauce/concord";
import { shortNpub } from "../helpers/util";
import { useNickname } from "./use-nickname";

/**
 * A user's display name as a plain string, for places that can't render
 * `<UserName>` (placeholders, titles, <option>s). Short npub until the profile loads.
 * Given a `community`, the member's nickname there wins.
 */
export function useDisplayName(pubkey: string, community?: ConcordCommunity): string {
  const nickname = useNickname(community, pubkey);
  const profile$ = useMemo(
    () => castUser(pubkey, eventStore).replaceable(0).pipe(castEventStream(Profile, eventStore)),
    [pubkey],
  );
  const profile = use$(profile$) as Profile | undefined;
  return nickname || profile?.displayName || shortNpub(pubkey);
}
