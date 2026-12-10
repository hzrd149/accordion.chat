import { useCallback, useEffect, useMemo, useRef } from "react";
import { use$ } from "applesauce-react/hooks";
import type { ConcordCommunity } from "@applesauce/concord";
import { distinctUntilChanged, map, scan } from "rxjs";
import { foldChannel, type ChannelProjection } from "../chat/fold";
import { PagedFeed } from "../chat/paged-feed";
import { exposeFeed } from "../helpers/feed-debug";
import { rumorMs } from "@applesauce/concord/helpers";

const EMPTY: ChannelProjection = { messages: [], threads: new Map() };

/** View-owned pagination over SDK-verified windows; the SDK retains all storage,
 * admission, deletion, reaction and history synchronization responsibilities.
 */
export function useChannelFeed(community: ConcordCommunity | undefined, channelId: string) {
  const seekVersion = useRef(0);
  const channel = use$(() => community?.channels$.pipe(
    map((channels) => channels.find((candidate) => candidate.id === channelId)),
    distinctUntilChanged(),
  ), [community, channelId]);
  const feed = useMemo(() => {
    return channel && new PagedFeed(
      (before) => channel.messageWindow$({ limit: 50, before }),
      (message) => message.rumor.id,
      (message) => ({ id: message.rumor.id, ms: rumorMs(message.rumor) }),
    );
  }, [channel]);
  const projected = useMemo(() => feed?.state$.pipe(
    scan((previous, state) => ({
      ...state,
      projection: foldChannel(state.rows, previous.projection),
    }), { ...feed.state$.value, projection: EMPTY }),
    map(({ projection, ...state }) => ({ ...state, ...projection })),
  ), [feed]);
  const state = use$(projected);
  useEffect(() => {
    seekVersion.current++;
    feed?.start();
    const unexpose = channel && feed ? exposeFeed(channel, feed as PagedFeed<unknown>) : undefined;
    return () => {
      unexpose?.();
      feed?.dispose();
    };
  }, [feed, channel]);
  // The channel on screen catches up first (CORD SDK foreground priority); leaving it
  // restores the community defaults. Only current catchup is prioritized; live and
  // history follow the defaults.
  useEffect(() => {
    if (!channel) return;
    channel.setSync({ priority: "foreground" });
    return () => channel.resetSync();
  }, [channel]);
  const seekMessage = useCallback(async (id: string) => {
    const version = ++seekVersion.current;
    if (!feed || !channel) return false;
    if (feed.state$.value.rows.some((message) => message.rumor.id === id)) return true;
    const rumor = await channel.findRumor(id);
    if (version !== seekVersion.current) return false;
    if (!rumor) return false;
    // The cursor is exclusive; an empty id includes all rows at this millisecond.
    feed.seek({ ms: rumorMs(rumor), id: "" });
    return true;
  }, [feed, channel]);
  const latest = useCallback(() => {
    seekVersion.current++;
    feed?.latest();
  }, [feed]);
  return {
    messages: state?.messages ?? EMPTY.messages,
    threads: state?.threads ?? EMPTY.threads,
    loading: state?.loading ?? true,
    localEnd: state?.localEnd ?? false,
    error: state?.error,
    loadOlder: feed?.loadOlder,
    retry: feed?.retry,
    anchored: state?.anchored ?? false,
    latest,
    seekMessage,
  };
}
