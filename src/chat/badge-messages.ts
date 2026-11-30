import { useMemo } from "react";
import { use$ } from "applesauce-react/hooks";
import type { ConcordCommunity } from "@applesauce/concord";
import { rumorMs } from "@applesauce/concord/helpers";
import { auditTime, combineLatest, distinctUntilChanged, map, of, shareReplay, switchMap, type Observable } from "rxjs";

export interface BadgeMessage {
  author: string;
  ms: number;
  content: string;
}

const streams = new WeakMap<ConcordCommunity, Map<string, Observable<BadgeMessage[]>>>();
const NO_ENTRIES: (readonly [string, BadgeMessage[]])[] = [];

/** Bounded, SDK-authorized messages only. Badges do not need a presentation fold,
 * reaction timeline, attachment parsing, or thread grouping. */
export function channelBadgeMessages(community: ConcordCommunity, channelId: string): Observable<BadgeMessage[]> {
  let channels = streams.get(community);
  if (!channels) {
    channels = new Map();
    streams.set(community, channels);
  }
  let stream = channels.get(channelId);
  if (!stream) {
    stream = community.channels$.pipe(
      map((handles) => handles.find((channel) => channel.id === channelId)),
      distinctUntilChanged(),
      switchMap((channel) => channel ? channel.messages$ : of([])),
      auditTime(0),
      map((messages) => messages.filter(({ rumor }) => rumor.kind === 9).map(({ rumor, content }) => ({
        author: rumor.pubkey, ms: rumorMs(rumor), content,
      }))),
      distinctUntilChanged((a, b) => a.length === b.length && a.every((row, i) =>
        row.author === b[i].author && row.ms === b[i].ms && row.content === b[i].content)),
      shareReplay({ bufferSize: 1, refCount: true }),
    );
    channels.set(channelId, stream);
  }
  return stream;
}

export function useBadgeEntries(community: ConcordCommunity | undefined, channelIds: string[], enabled: boolean) {
  const idsKey = [...channelIds].sort().join(",");
  const entries$ = useMemo(() => {
    if (!community || !enabled || !idsKey) return undefined;
    return combineLatest(idsKey.split(",").map((id) =>
      channelBadgeMessages(community, id).pipe(map((messages) => [id, messages] as const)),
    )).pipe(auditTime(250));
  }, [community, enabled, idsKey]);
  return use$(entries$) ?? NO_ENTRIES;
}
