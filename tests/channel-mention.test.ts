// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router";
import { BehaviorSubject } from "rxjs";
import { expect, it } from "vitest";
import type { ConcordCommunity } from "@applesauce/concord";
import { ChannelMention } from "../src/components/ChannelMention";

function Location() {
  return createElement("output", null, useLocation().pathname);
}

it("links to stable channel IDs and reacts to renames and lost access", async () => {
  const id = "a".repeat(64);
  const channels = new BehaviorSubject([{ channel_id: id, name: "general", accessible: true }]);
  const community = { channelViews$: channels, material: { community_id: "community" } } as unknown as ConcordCommunity;
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () => root.render(createElement(MemoryRouter, null,
      createElement("div", { "data-mention": true }, createElement(ChannelMention, { community, id, link: true })),
      createElement(Location),
    )));
    const mention = container.querySelector("[data-mention]")!;
    expect(container.querySelector("a")?.getAttribute("href")).toBe(`/c/community/${id}`);
    expect(mention.textContent).toBe("#general");
    await act(async () => { container.querySelector("a")!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 })); });
    expect(container.querySelector("output")?.textContent).toBe(`/c/community/${id}`);
    await act(async () => { channels.next([{ channel_id: id, name: "renamed", accessible: true }]); });
    expect(mention.textContent).toBe("#renamed");
    await act(async () => { channels.next([{ channel_id: id, name: "secret", accessible: false }]); });
    expect(container.querySelector("a")).toBeNull();
    expect(mention.textContent).toBe("#unavailable-channel");
    await act(async () => { channels.next([]); });
    expect(mention.textContent).toBe("#unavailable-channel");
  } finally {
    await act(async () => root.unmount());
  }
});
