// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { BehaviorSubject } from "rxjs";
import { expect, it, vi } from "vitest";
import type { ConcordChannel, ConcordChannelMessage, ConcordCommunity } from "@applesauce/concord";
import type { MessagePage } from "../src/chat/paged-feed";
import { useChannelFeed } from "../src/hooks/use-channel-feed";

const message = (id: string): ConcordChannelMessage => ({
  rumor: { id, pubkey: "alice", kind: 9, content: id, tags: [], created_at: Number(id) },
  content: id,
});

it("starts after channel discovery, foregrounds its sync, folds SDK reactions, and tears down on channel removal", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const channels$ = new BehaviorSubject<ConcordChannel[]>([]);
  const page$ = new BehaviorSubject<MessagePage<ConcordChannelMessage>>({
    rows: [message("5")], complete: true,
  });
  const read = vi.fn(() => page$.asObservable());
  const setSync = vi.fn();
  const resetSync = vi.fn();
  const channel = { id: "channel", messageWindow$: read, setSync, resetSync } as unknown as ConcordChannel;
  const community = { channels$ } as unknown as ConcordCommunity;
  const host = document.createElement("div");
  const root = createRoot(host);
  function View() {
    const feed = useChannelFeed(community, "channel");
    return createElement("div", null, feed.loading ? "loading" : feed.messages.map((row) =>
      `${row.id}:${row.reactions[0]?.count ?? 0}`).join(","));
  }
  try {
    await act(async () => root.render(createElement(View)));
    expect(host.textContent).toBe("loading");
    expect(read).not.toHaveBeenCalled();
    await act(async () => channels$.next([channel]));
    expect(read).toHaveBeenCalledWith({ limit: 50, before: undefined });
    expect(setSync).toHaveBeenCalledWith({ priority: "foreground" });
    expect(host.textContent).toBe("5:0");
    await act(async () => page$.next({
      rows: [{
        ...message("5"),
        reactions: [{ id: "r", kind: 7, pubkey: "bob", created_at: 6, content: "👍", tags: [["e", "5"]] }],
      }],
      complete: true,
    }));
    expect(host.textContent).toBe("5:1");
    await act(async () => channels$.next([]));
    expect(host.textContent).toBe("loading");
    expect(page$.observed).toBe(false);
    expect(resetSync).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
    expect(channels$.observed).toBe(false);
    vi.unstubAllGlobals();
  }
});
