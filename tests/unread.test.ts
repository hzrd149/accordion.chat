// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { BehaviorSubject } from "rxjs";
import { expect, it, vi } from "vitest";
import type { ChannelUnread, ConcordChannelMessage, ConcordCommunity, UnreadCount } from "@applesauce/concord";
import type { ChatMessage } from "../src/chat/fold";
import { useMarkRead, useNewMessagesDivider } from "../src/chat/useUnread";

const count = (n: number): UnreadCount => ({ count: n, capped: false, coverage: "ready" });
const summary = (messages: number): ChannelUnread =>
  ({ messages: count(messages), mentions: count(0), threadReplies: count(0), readBoundary: {} } as unknown as ChannelUnread);
const row = (id: string) => ({ rumor: { id } }) as unknown as ConcordChannelMessage;
const chat = (id: string) => ({ id, deleted: false }) as unknown as ChatMessage;

function setup() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  const unread$ = new BehaviorSubject(summary(0));
  const unreadMessages$ = new BehaviorSubject<ConcordChannelMessage[]>([row("b"), row("c")]);
  const markRead = vi.fn().mockResolvedValue(undefined);
  const channel = { unread$, unreadMessages$: () => unreadMessages$, markRead };
  const community = { communityId: "community", getChannel: () => channel } as unknown as ConcordCommunity;
  return { unread$, unreadMessages$, markRead, community };
}

it("marks the channel's whole unread summary read only while active, once per summary", async () => {
  const { unread$, markRead, community } = setup();
  const host = document.createElement("div");
  const root = createRoot(host);
  let active = false;
  const View = () => (useMarkRead(community, "channel", active), null);
  await act(async () => root.render(createElement(View)));
  await act(async () => unread$.next(summary(3)));
  expect(markRead).not.toHaveBeenCalled();

  active = true;
  await act(async () => root.render(createElement(View)));
  expect(markRead).toHaveBeenCalledTimes(1);
  expect(markRead).toHaveBeenCalledWith(unread$.value.readBoundary);
  await act(async () => root.render(createElement(View)));
  expect(markRead).toHaveBeenCalledTimes(1);

  // A message arriving while at the bottom is read through as well.
  await act(async () => unread$.next(summary(1)));
  expect(markRead).toHaveBeenCalledTimes(2);
  await act(async () => unread$.next(summary(0)));
  expect(markRead).toHaveBeenCalledTimes(2);
  await act(async () => root.unmount());
});

it("freezes the divider on the unread set captured at entry", async () => {
  const { unreadMessages$, community } = setup();
  const host = document.createElement("div");
  const root = createRoot(host);
  let messages = [chat("a"), chat("b"), chat("c")];
  const View = () => {
    const { dividerId, captured } = useNewMessagesDivider(community, "channel", messages);
    return createElement("div", null, `${captured}:${dividerId ?? ""}`);
  };
  await act(async () => root.render(createElement(View)));
  expect(host.textContent).toBe("true:b");

  // Marking read empties the live set; arrivals during the visit get no divider.
  await act(async () => unreadMessages$.next([row("d")]));
  messages = [...messages, chat("d")];
  await act(async () => root.render(createElement(View)));
  expect(host.textContent).toBe("true:b");
  await act(async () => root.unmount());
});
