import { afterEach, expect, it, vi } from "vitest";
import { BehaviorSubject, defer, finalize } from "rxjs";
import type { ConcordChannelMessage, ConcordCommunity } from "@applesauce/concord";
import { nip19 } from "nostr-tools";
import { channelBadgeMessages, type BadgeMessage } from "../src/chat/badge-messages";
import { summarize } from "../src/chat/useUnread";

afterEach(() => vi.useRealTimers());

it("shares badge reads, ignores reactions and replies, follows SDK edits/removals, and releases subscriptions", async () => {
  vi.useFakeTimers();
  const pubkey = "a".repeat(64);
  const mention = `nostr:${nip19.npubEncode(pubkey)}`;
  const message: ConcordChannelMessage = {
    rumor: { id: "message", kind: 9, pubkey: "other", created_at: 1, tags: [], content: "original" },
    content: "original",
  };
  const source = new BehaviorSubject([message]);
  const subscribe = vi.fn();
  const unsubscribe = vi.fn();
  const timeline$ = vi.fn(() => { throw new Error("Badges must not query effects"); });
  const channel = {
    id: "channel",
    messages$: defer(() => { subscribe(); return source.pipe(finalize(unsubscribe)); }),
    timeline$,
  };
  const channels$ = new BehaviorSubject<(typeof channel)[]>([]);
  const community = { channels$ } as unknown as ConcordCommunity;
  const snapshots: BadgeMessage[][] = [];
  const first = channelBadgeMessages(community, "channel").subscribe((rows) => snapshots.push(rows));
  const second = channelBadgeMessages(community, "channel").subscribe();
  await vi.runAllTimersAsync();
  expect(snapshots.at(-1)).toEqual([]);
  channels$.next([channel]);
  await vi.runAllTimersAsync();
  expect(subscribe).toHaveBeenCalledTimes(1);
  expect(summarize(snapshots.at(-1)!, 0, pubkey)).toEqual({ count: 1, mention: false });
  const emissions = snapshots.length;
  source.next([
    { ...message, reactions: [{ ...message.rumor, kind: 7, id: "reaction" }] },
    { ...message, rumor: { ...message.rumor, kind: 1111, id: "reply" }, content: mention },
  ]);
  await vi.runAllTimersAsync();
  expect(snapshots).toHaveLength(emissions);
  source.next([{ ...message, content: mention }]);
  await vi.runAllTimersAsync();
  expect(summarize(snapshots.at(-1)!, 0, pubkey)).toEqual({ count: 1, mention: true });
  expect(summarize(snapshots.at(-1)!, 1000, pubkey)).toEqual({ count: 0, mention: false });
  source.next([]);
  await vi.runAllTimersAsync();
  expect(summarize(snapshots.at(-1)!, 0, pubkey)).toEqual({ count: 0, mention: false });
  source.next([message]);
  await vi.runAllTimersAsync();
  channels$.next([]);
  await vi.runAllTimersAsync();
  expect(snapshots.at(-1)).toEqual([]);
  expect(unsubscribe).toHaveBeenCalledTimes(1);
  channels$.next([channel]);
  await vi.runAllTimersAsync();
  first.unsubscribe();
  expect(unsubscribe).toHaveBeenCalledTimes(1);
  second.unsubscribe();
  expect(unsubscribe).toHaveBeenCalledTimes(2);
  expect(timeline$).not.toHaveBeenCalled();
});
