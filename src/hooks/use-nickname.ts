import { use$ } from "applesauce-react/hooks";
import type { ConcordCommunity } from "@applesauce/concord";
import { communityNicknames$ } from "../helpers/nicknames";

/** A member's current nickname in `community` (CORD-04 §10), or undefined outside a community. */
export function useNickname(community: ConcordCommunity | undefined, pubkey: string | null | undefined): string | undefined {
  const names = use$(() => (community ? communityNicknames$(community) : undefined), [community]);
  return pubkey ? names?.get(pubkey) : undefined;
}
