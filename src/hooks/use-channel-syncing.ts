import { use$ } from "applesauce-react/hooks";
import type { ConcordChannelSyncStatus, ConcordCommunity } from "@applesauce/concord";
import { distinctUntilChanged, map } from "rxjs";

/** Whether this device is actively reading a channel's messages (current catch-up or history). Observing only. */
export function isChannelSyncing(status: ConcordChannelSyncStatus | undefined): boolean {
  return status?.current === "running" || status?.history === "running";
}

export function useChannelSyncing(community: ConcordCommunity | undefined, channelId: string): boolean {
  return use$(() => community?.getChannel(channelId)?.syncStatus$.pipe(
    map(isChannelSyncing),
    distinctUntilChanged(),
  ), [community, channelId]) ?? false;
}
