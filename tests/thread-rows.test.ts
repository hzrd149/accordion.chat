import { afterEach, expect, it, vi } from "vitest";
import { BehaviorSubject, defer, finalize } from "rxjs";
import type { ConcordChannelMessage, ConcordCommunity } from "@applesauce/concord";
import { channelThreadRows, type ThreadRow } from "../src/chat/threads";

afterEach(() => vi.useRealTimers());

it("shares thread reads, skips reaction and edit churn, follows removals and releases subscriptions", async () => {
  vi.useFakeTimers();
  const message: ConcordChannelMessage = {
    rumor: { id: "message", kind: 9, pubkey: "other", created_at: 1, tags: [], content: "original" },
    content: "original",
  };
  const reply: ConcordChannelMessage = { ...message, rumor: { ...message.rumor, kind: 1111, id: "reply" } };
  const source = new BehaviorSubject([message]);
  const subscribe = vi.fn();
  const unsubscribe = vi.fn();
  const channel = { id: "channel", messages$: defer(() => { subscribe(); return source.pipe(finalize(unsubscribe)); }) };
  const channels$ = new BehaviorSubject<(typeof channel)[]>([]);
  const community = { channels$ } as unknown as ConcordCommunity;
  const snapshots: ThreadRow[][] = [];
  const first = channelThreadRows(community, "channel").subscribe((rows) => snapshots.push(rows));
  const second = channelThreadRows(community, "channel").subscribe();
  await vi.runAllTimersAsync();
  expect(snapshots.at(-1)).toEqual([]);
  channels$.next([channel]);
  await vi.runAllTimersAsync();
  expect(subscribe).toHaveBeenCalledTimes(1);
  expect(snapshots.at(-1)!.map((row) => row.rumor.id)).toEqual(["message"]);
  const emissions = snapshots.length;
  source.next([{ ...message, content: "edited", reactions: [{ ...message.rumor, kind: 7, id: "reaction" }] }]);
  await vi.runAllTimersAsync();
  expect(snapshots.length).toBe(emissions);
  source.next([message, reply]);
  await vi.runAllTimersAsync();
  expect(snapshots.at(-1)!.map((row) => row.rumor.kind)).toEqual([9, 1111]);
  source.next([]);
  await vi.runAllTimersAsync();
  expect(snapshots.at(-1)).toEqual([]);
  channels$.next([]);
  await vi.runAllTimersAsync();
  expect(unsubscribe).toHaveBeenCalledTimes(1);
  first.unsubscribe();
  second.unsubscribe();
});
