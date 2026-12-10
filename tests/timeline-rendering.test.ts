// @vitest-environment jsdom
import { act, createElement, createRef, memo } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, vi } from "vitest";
import type { ChatMessage } from "../src/chat/fold";
import type { ChannelMessage as MessageComponent } from "../src/views/channel/ChannelMessage";
import { ChannelTimeline, type ChannelTimelineHandle } from "../src/views/channel/ChannelTimeline";
import { foldChannel } from "../src/chat/fold";
import type { ConcordChannelMessage } from "@applesauce/concord";

const renders = vi.hoisted(() => new Map<string, number>());
vi.mock("../src/hooks/use-dev-mode", () => ({ useDevMode: () => false }));
vi.mock("../src/views/channel/ChannelMessage", () => ({
  ChannelMessage: memo(({ m }: Parameters<typeof MessageComponent>[0]) => {
    renders.set(m.id, (renders.get(m.id) ?? 0) + 1);
    return createElement("div", { "data-msg-id": m.id }, m.content);
  }),
}));

const row = (id: string, author: string, time: number): ConcordChannelMessage => ({
  rumor: { id, kind: 9, pubkey: author, content: id, tags: [], created_at: time }, content: id,
});

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  vi.stubGlobal("CSS", { escape: (value: string) => value });
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600);
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800);
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(48);
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) {
    return Number.parseFloat(this.firstElementChild instanceof HTMLElement ? this.firstElementChild.style.height : "") || 600;
  });
  HTMLElement.prototype.scrollTo = function (options) {
    if (typeof options === "object") this.scrollTop = options.top ?? 0;
    queueMicrotask(() => this.dispatchEvent(new Event("scroll")));
  };
});

it("skips parent-only renders and untouched rows; regrouping never remounts a message", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  renders.clear();
  const host = document.createElement("div");
  const root = createRoot(host);
  const props = {
    ref: createRef<ChannelTimelineHandle>(), channelName: "chat", ownerPubkey: "owner", myPubkey: "me",
    canWrite: true, community: undefined, channelId: "channel", dividerId: undefined,
    historyLoading: false, historyLocalEnd: true,
    favorites: [], quickReactions: [], onReply: vi.fn(), onJumpToMessage: vi.fn(), onThread: vi.fn(), onAtBottomChange: vi.fn(),
  };
  const render = async (messages: ChatMessage[]) => {
    await act(async () => root.render(createElement(ChannelTimeline, { ...props, messages })));
  };
  const first = row("first", "alice", 1000);
  const second = row("second", "bob", 1001);
  let view = foldChannel([first, second]);
  try {
    await render(view.messages);
    const node = host.querySelector('[data-msg-id="second"]');
    await render(view.messages);
    expect([...renders.values()]).toEqual([1, 1]);

    const third = row("third", "bob", 1002);
    view = foldChannel([first, second, third], view);
    await render(view.messages);
    expect(renders.get("first")).toBe(1);
    expect(renders.get("second")).toBe(1);
    expect(renders.get("third")).toBe(1);

    // Historical input changes a group's first ID. It must not move existing
    // rows between keyed parent containers (which remounts their media).
    const history = row("history", "bob", 1000.5);
    view = foldChannel([first, history, second, third], view);
    await render(view.messages);
    expect(host.querySelector('[data-msg-id="second"]')).toBe(node);
    expect(renders.get("third")).toBe(1);

    view = foldChannel([{ ...first, reactions: [{
      id: "reaction", kind: 7, pubkey: "me", content: "👍", created_at: 1003, tags: [["e", "first"]],
    }] }, history, second, third], view);
    await render(view.messages);
    expect(renders.get("first")).toBe(2);
    expect(renders.get("third")).toBe(1);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  }
});

it("mounts a bounded window of a long history and jumps to an unmounted message", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const ref = createRef<ChannelTimelineHandle>();
  const onAtBottomChange = vi.fn();
  const messages = foldChannel(Array.from({ length: 10_000 }, (_, i) => row(`m${i}`, "alice", i))).messages;
  try {
    await act(async () => root.render(createElement(ChannelTimeline, {
      ref, messages, channelName: "chat", ownerPubkey: "owner", myPubkey: "me",
      canWrite: true, community: undefined, channelId: "channel", dividerId: undefined,
      historyLoading: false, historyLocalEnd: true,
      favorites: [], quickReactions: [], onReply: vi.fn(), onJumpToMessage: vi.fn(), onThread: vi.fn(), onAtBottomChange,
    })));
    expect(host.querySelectorAll("[data-msg-id]").length).toBeLessThan(60);
    expect(host.querySelector('[data-msg-id="m9999"]')).not.toBeNull();
    expect(host.querySelector('[data-msg-id="m5000"]')).toBeNull();
    const bottomNotifications = onAtBottomChange.mock.calls.length;
    const scroll = host.querySelector('[class*="overflow-anchor"]')!;
    await act(async () => {
      for (let i = 0; i < 20; i++) scroll.dispatchEvent(new Event("scroll"));
    });
    expect(onAtBottomChange).toHaveBeenCalledTimes(bottomNotifications);
    await act(async () => { expect(ref.current!.scrollToMessage("m5000")).toBe(true); });
    expect(host.querySelector('[data-msg-id="m5000"]')).not.toBeNull();
    // Rows mount early enough for useAttachmentSources to start loading media,
    // in both scroll directions, rather than waiting until they enter view.
    // The scroller is column-reverse: rows sit `bottom` px above its end and
    // scrollTop runs negative going up.
    const element = scroll as HTMLElement;
    const fromBottom = -element.scrollTop;
    const mounted = [...host.querySelectorAll<HTMLElement>("[data-index]")]
      .sort((a, b) => Number(a.dataset.index) - Number(b.dataset.index));
    const visible = mounted.filter((row) => {
      const bottom = Number.parseFloat(row.style.bottom);
      return bottom + row.offsetHeight > fromBottom && bottom < fromBottom + element.clientHeight;
    });
    expect(Number(visible[0].dataset.index) - Number(mounted[0].dataset.index)).toBeGreaterThanOrEqual(16);
    expect(Number(mounted.at(-1)!.dataset.index) - Number(visible.at(-1)!.dataset.index)).toBeGreaterThanOrEqual(16);
    expect(onAtBottomChange).toHaveBeenLastCalledWith(false);
    expect(ref.current!.scrollToMessage("missing")).toBe(false);
    expect(host.querySelectorAll("[data-msg-id]").length).toBeLessThan(60);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  }
});

it("requests older pages near the top and preserves the reading anchor on prepend", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const ref = createRef<ChannelTimelineHandle>();
  const loadOlder = vi.fn();
  const callbacks = { onReply: vi.fn(), onJumpToMessage: vi.fn(), onThread: vi.fn(), onAtBottomChange: vi.fn() };
  let messages = foldChannel(Array.from({ length: 100 }, (_, i) => row(`m${i + 100}`, "alice", i + 100))).messages;
  const render = async (loading = false) => {
    await act(async () => root.render(createElement(ChannelTimeline, {
      ref, messages, channelName: "chat", ownerPubkey: "owner", myPubkey: "me",
      canWrite: true, community: undefined, channelId: "channel", dividerId: undefined,
      favorites: [], quickReactions: [], ...callbacks,
      historyLoading: loading, historyLocalEnd: false, onLoadOlder: loadOlder,
    })));
  };
  try {
    await render();
    loadOlder.mockClear();
    await act(async () => { ref.current!.scrollToMessage("m105", "start"); });
    expect(loadOlder).toHaveBeenCalled();
    const scroll = host.querySelector<HTMLElement>('[class*="overflow-anchor"]')!;
    // Height of m105 above the viewport's bottom edge.
    const position = () => Number.parseFloat(host.querySelector<HTMLElement>('[data-msg-id="m105"]')!.closest<HTMLElement>("[data-index]")!.style.bottom) + scroll.scrollTop;
    const before = position();
    await render(true);
    loadOlder.mockClear();
    messages = [...foldChannel(Array.from({ length: 50 }, (_, i) => row(`m${i + 50}`, "alice", i + 50))).messages, ...messages];
    await render();
    expect(position()).toBeCloseTo(before);
    expect(host.querySelectorAll("[data-msg-id]").length).toBeLessThan(60);
    expect(loadOlder).not.toHaveBeenCalled();

    // A new message arriving at the bottom must not move what a scrolled-up reader sees.
    messages = [...messages, ...foldChannel([row("m200", "bob", 200)]).messages];
    await render();
    await act(async () => {});
    expect(position()).toBeCloseTo(before);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  }
});
