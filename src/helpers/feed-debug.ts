// Diagnostics for performance tests and hang reports: open channel feeds by id,
// each with a snapshot of its pager and SDK sync status and a direct loadOlder.
// Registered only when the test driver is built in (VITE_TEST_DRIVER=1) or
// localStorage["accordion:debug-feeds"] is "1".
import type { ConcordChannel } from "@applesauce/concord";
import type { PagedFeed } from "../chat/paged-feed";

export interface FeedHandle {
  snapshot: () => unknown;
  loadOlder: () => void;
}

export const openFeeds = new Map<string, FeedHandle>();

function enabled() {
  if (import.meta.env.VITE_TEST_DRIVER === "1") return true;
  try {
    return typeof window !== "undefined" && window.localStorage.getItem("accordion:debug-feeds") === "1";
  } catch {
    return false;
  }
}

/** Expose an open channel feed for inspection; returns the cleanup. */
export function exposeFeed(channel: ConcordChannel, feed: PagedFeed<unknown>): () => void {
  if (!enabled()) return () => {};
  let sync: unknown;
  const subscription = channel.syncStatus$.subscribe((value) => { sync = value; });
  const handle: FeedHandle = {
    snapshot: () => ({
      at: Date.now(),
      state: { ...feed.state$.value, rows: feed.state$.value.rows.length },
      ...feed.inspect(),
      sync,
    }),
    loadOlder: feed.loadOlder,
  };
  openFeeds.set(channel.id, handle);
  return () => {
    subscription.unsubscribe();
    if (openFeeds.get(channel.id) === handle) openFeeds.delete(channel.id);
  };
}
