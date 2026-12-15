import { useMemo } from "react";
import { use$ } from "applesauce-react/hooks";
import {
  createDiscoverFeed, EMPTY_DISCOVER_STATE, type DiscoverFeedState, type DiscoverScope,
} from "../services/discover";

/**
 * The shared Discover feed for `scope`. Subscribing starts it (in Network
 * scope this also starts loading the viewer's social graph); the last
 * unsubscriber stops it, Network after a short grace and Global at once. The result keeps its identity
 * while the feed state does; call `loadOlder` from a scroll sentinel.
 */
export function useDiscover(scope: DiscoverScope): DiscoverFeedState & { loadOlder: () => void } {
  const feed = createDiscoverFeed(scope);
  const state = use$(feed.state$) ?? EMPTY_DISCOVER_STATE;
  return useMemo(() => ({ ...state, loadOlder: feed.loadOlder }), [state, feed]);
}
