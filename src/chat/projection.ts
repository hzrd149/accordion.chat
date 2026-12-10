import { auditTime, distinctUntilChanged, map, of, scan, shareReplay, switchMap, type Observable } from "rxjs";
import type { ConcordChannelMessage, ConcordCommunity } from "@applesauce/concord";
import { foldChannel, type ChannelProjection } from "./fold";

const projections = new WeakMap<ConcordCommunity, Map<string, Observable<ChannelProjection>>>();

// SDK message wrappers/arrays can be rebuilt when unrelated plane inputs change.
// Compare the actual presentation inputs before allocating another full fold.
function sameInputs(messages: readonly ConcordChannelMessage[], nextMessages: readonly ConcordChannelMessage[]): boolean {
  return messages.length === nextMessages.length && messages.every((message, index) => {
    const next = nextMessages[index];
    const reactions = message.reactions ?? [], nextReactions = next.reactions ?? [];
    return message.rumor === next.rumor && message.edit === next.edit && message.content === next.content &&
      reactions.length === nextReactions.length && reactions.every((reaction, i) => reaction === nextReactions[i]);
  });
}

/** Share one presentation fold per active channel across threads and mention views.
 * refCount releases store subscriptions and replayed history after the last consumer leaves.
 */
export function channelProjection(community: ConcordCommunity, channelId: string): Observable<ChannelProjection> {
  let channels = projections.get(community);
  if (!channels) {
    channels = new Map();
    projections.set(community, channels);
  }
  let projection = channels.get(channelId);
  if (!projection) {
    projection = community.channels$.pipe(
      map((handles) => handles.find((channel) => channel.id === channelId)),
      distinctUntilChanged(),
      switchMap((channel) => channel ? channel.messages$ : of([])),
      // Hydration and authority updates can emit synchronously many times.
      // Fold the settled snapshot once per task, including both ban and authority changes.
      auditTime(0),
      distinctUntilChanged(sameInputs),
      scan((previous: ChannelProjection, messages) => foldChannel(messages, previous),
        { messages: [], threads: new Map() }),
      distinctUntilChanged(),
      shareReplay({ bufferSize: 1, refCount: true }),
    );
    channels.set(channelId, projection);
  }
  return projection;
}
