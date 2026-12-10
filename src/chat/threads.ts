// Threads you're part of, community-wide: the "Threads" view and its sidebar dot.
//
// A thread is a channel message (kind 9) with NIP-22 replies (kind 1111) rooted on it,
// or a forum post. You're part of it when you wrote the root or any reply. Replies and
// thread activity never count as Mentions; the view has its own per-thread read cursor.
//
// Reads each channel's bounded, SDK-authorized `messages$` window, so a thread whose
// root has left the loaded window drops out of the list. Grouping is the SDK's
// `groupThreads` (CORD-03 §3); this module only adds participation and "new".

import { useMemo } from "react";
import { use$ } from "applesauce-react/hooks";
import type { ConcordCommunity } from "@applesauce/concord";
import { getSubject, groupThreads } from "@applesauce/concord/helpers";
import type { Rumor } from "applesauce-core/helpers";
import { auditTime, combineLatest, distinctUntilChanged, map, of, shareReplay, switchMap, type Observable } from "rxjs";

/** A channel row as `groupThreads` reads it. */
export interface ThreadRow {
  rumor: Rumor;
}

export interface ThreadActivity {
  channelId: string;
  rootId: string;
  rootAuthor: string;
  /** Whether the root is a forum post (opens as a post rather than in the side panel). */
  post: boolean;
  replyCount: number;
  /** Newest reply's time, or the root's when it has none (ms). */
  lastMs: number;
  /** Who wrote the newest reply (undefined without replies). */
  lastAuthor?: string;
  /** Distinct repliers, newest first. */
  repliers: string[];
}

/** One channel's threads that `pubkey` started or replied in. */
export function channelThreads(channelId: string, rows: readonly ThreadRow[], pubkey: string): ThreadActivity[] {
  const out: ThreadActivity[] = [];
  for (const thread of groupThreads(rows)) {
    const root = thread.root.rumor;
    const replies = thread.replies;
    if (root.pubkey !== pubkey && !replies.some((r) => r.rumor.pubkey === pubkey)) continue;
    const newest = replies.at(-1);
    out.push({
      channelId,
      rootId: root.id,
      rootAuthor: root.pubkey,
      post: root.kind === 11 || getSubject(root) !== undefined,
      replyCount: thread.replyCount,
      lastMs: thread.lastActivity,
      lastAuthor: newest?.rumor.pubkey,
      repliers: [...new Set(replies.map((r) => r.rumor.pubkey).reverse())],
    });
  }
  return out;
}

/** Every thread `pubkey` is part of across `entries`, newest activity first. */
export function participatedThreads(entries: readonly (readonly [string, readonly ThreadRow[]])[], pubkey: string): ThreadActivity[] {
  if (!pubkey) return [];
  return entries.flatMap(([channelId, rows]) => channelThreads(channelId, rows, pubkey)).sort((a, b) => b.lastMs - a.lastMs);
}

/** Whether a thread has a reply you haven't seen: newer than its cursor and not yours. */
export function threadHasNew(thread: ThreadActivity, pubkey: string, lastRead: number): boolean {
  return thread.lastAuthor !== undefined && thread.lastAuthor !== pubkey && thread.lastMs > lastRead;
}

const streams = new WeakMap<ConcordCommunity, Map<string, Observable<ThreadRow[]>>>();

/** One shared stream per channel of its message and reply rumors; reaction and edit changes don't re-emit. */
export function channelThreadRows(community: ConcordCommunity, channelId: string): Observable<ThreadRow[]> {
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
      map((messages) => messages.map(({ rumor }) => ({ rumor }))),
      distinctUntilChanged((a, b) => a.length === b.length && a.every((row, i) => row.rumor === b[i].rumor)),
      shareReplay({ bufferSize: 1, refCount: true }),
    );
    channels.set(channelId, stream);
  }
  return stream;
}

const NO_THREADS: ThreadActivity[] = [];

/** Threads `pubkey` is part of across the given (accessible) channels. */
export function useParticipatedThreads(
  community: ConcordCommunity | undefined,
  channelIds: string[],
  pubkey: string,
): ThreadActivity[] {
  const idsKey = [...channelIds].sort().join(",");
  const entries$ = useMemo(() => {
    if (!community || !pubkey || !idsKey) return undefined;
    return combineLatest(idsKey.split(",").map((id) =>
      channelThreadRows(community, id).pipe(map((rows) => [id, rows] as const)),
    )).pipe(auditTime(250));
  }, [community, pubkey, idsKey]);
  const entries = use$(entries$);
  return useMemo(() => entries ? participatedThreads(entries, pubkey) : NO_THREADS, [entries, pubkey]);
}
