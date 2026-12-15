// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DiscoverCard, DiscoverFeedState, DiscoverScope } from "../src/services/discover";
import type { SocialGraphView } from "../src/services/social-graph";

const VIEWER = "a".repeat(64);
const FRIEND = "b".repeat(64);
const STRANGER = "c".repeat(64);

const feed = vi.hoisted(() => ({
  states: {} as Partial<Record<string, Partial<DiscoverFeedState>>>,
  scopes: [] as string[],
  loadOlder: vi.fn(),
  graph: undefined as unknown,
  status: undefined as unknown,
  ensure: vi.fn(async () => {}),
  activity: {} as Record<string, number | null>,
  channels: {} as Record<string, number>,
}));
vi.mock("../src/hooks/use-discover", () => ({
  useDiscover: (scope: DiscoverScope) => {
    feed.scopes.push(scope);
    return {
      cards: [], pending: 0, loading: false, exhausted: true, graphLoading: false, graphError: null,
      ...feed.states[scope], loadOlder: feed.loadOlder,
    };
  },
}));
vi.mock("../src/services/social-graph", () => ({
  socialGraph$: { name: "graph" },
  socialGraphStatus$: { name: "status" },
  ensureSocialGraph: feed.ensure,
  isInNetwork: (view: SocialGraphView | undefined, pubkey: string) => !!view && (pubkey === view.root || view.network.has(pubkey)),
}));
vi.mock("applesauce-react/hooks", () => ({
  use$: (source: { name?: string }) => (source?.name === "status" ? feed.status : feed.graph),
  useActiveAccount: () => ({ pubkey: VIEWER }),
}));
vi.mock("../src/hooks/use-card-activity", () => ({
  useInView: () => true,
  useCardSignals: (card: DiscoverCard, visible: boolean) =>
    (visible ? { activity: feed.activity[card.cid], channels: feed.channels[card.cid] } : {}),
}));
vi.mock("../src/components/User", () => ({ UserAvatar: () => null, UserName: ({ pubkey }: { pubkey: string }) => pubkey.slice(0, 4) }));
vi.mock("../src/components/modals", () => ({
  ConfirmModal: ({ title, body, confirmLabel, onConfirm, onClose }: {
    title: string; body: string; confirmLabel: string; onConfirm: () => void; onClose: () => void;
  }) => createElement("div", { "data-confirm": true },
    createElement("h2", null, title), body,
    createElement("button", { "data-confirm-ok": true, onClick: () => { onConfirm(); onClose(); } }, confirmLabel),
    createElement("button", { "data-confirm-cancel": true, onClick: onClose }, "Cancel")),
  JoinModal: ({ initialLink }: { initialLink: string }) => createElement("div", { "data-join": initialLink }),
}));

const { DiscoverView } = await import("../src/views/discover");
const { DISCOVER_GLOBAL_ACK_KEY } = await import("../src/services/discover-prefs");

function card(name: string, sharer: string, extra: Partial<DiscoverCard> = {}): DiscoverCard {
  const signer = name.toLowerCase().padEnd(8, "x");
  return {
    key: `${signer}:${sharer}`, cid: `cid-${name}`, sharer, listedAt: 1, linkSigner: signer, joined: false,
    link: `https://evil.example/invite/naddr1${signer}#tok${name}`,
    bundle: { name, description: `About ${name}` } as DiscoverCard["bundle"],
    ...extra,
  };
}

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let location = "";
function LocationProbe() {
  const { pathname, search } = useLocation();
  location = pathname + search;
  return null;
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  feed.states = {};
  feed.scopes = [];
  feed.graph = undefined;
  feed.status = undefined;
  feed.loadOlder.mockClear();
  feed.ensure.mockClear();
  feed.activity = {};
  feed.channels = {};
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

async function render(url = "/discover") {
  await act(async () => root.render(createElement(MemoryRouter, { initialEntries: [url] },
    createElement(DiscoverView, { mobileNav: null }), createElement(LocationProbe))));
}
const button = (label: string) =>
  [...host.querySelectorAll("button")].find((b) => b.textContent?.trim().toLowerCase() === label.toLowerCase());
const click = (element: Element | undefined) => act(async () => { (element as HTMLElement).click(); });

describe("DiscoverView", () => {
  it("shows skeletons for pending cards and a spinner while loading", async () => {
    feed.states.network = { cards: [card("Alpha", FRIEND)], pending: 3, loading: true, exhausted: false };
    await render();
    expect(host.querySelectorAll("[data-discover-card]")).toHaveLength(1);
    expect(host.querySelectorAll("[data-discover-skeleton]")).toHaveLength(3);
    expect(host.querySelector('[aria-label="Loading"]')).not.toBeNull();
  });

  it("filters cards by the search box", async () => {
    feed.states.network = { cards: [card("Alpha", FRIEND), card("Beta", FRIEND)] };
    await render();
    const input = host.querySelector<HTMLInputElement>('input[type="search"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "beta");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect([...host.querySelectorAll("[data-discover-card]")].map((el) => el.getAttribute("aria-label"))).toEqual(["View Beta"]);
  });

  it("offers Global from an empty network and from a network error", async () => {
    await render();
    expect(host.textContent).toContain("No communities yet");
    expect(button("Show Global")).toBeDefined();

    feed.states.network = { graphError: "boom" };
    await render();
    expect(host.textContent).toContain("Network unavailable");
    expect(host.textContent).not.toContain("No communities yet");
    expect(button("Show Global")).toBeDefined();
  });

  it("shows the network loading quietly", async () => {
    feed.states.network = { graphLoading: true, loading: true };
    await render();
    expect(host.textContent).toContain("Loading your network");
  });

  it("asks before Global, and Cancel stays on Network", async () => {
    await render();
    await click(button("Global"));
    expect(host.textContent).toContain("Show everyone's listings?");
    expect(location).toBe("/discover");
    await click(host.querySelector("[data-confirm-cancel]")!);
    expect(host.querySelector("[data-confirm]")).toBeNull();
    expect(location).toBe("/discover");
    expect(localStorage.getItem(DISCOVER_GLOBAL_ACK_KEY)).toBeNull();
    expect(feed.scopes.at(-1)).toBe("network");
  });

  it("remembers the acknowledgment and the scope once Show all is chosen", async () => {
    await render();
    await click(button("Global"));
    await click(host.querySelector("[data-confirm-ok]")!);
    expect(localStorage.getItem(DISCOVER_GLOBAL_ACK_KEY)).toBe("1");
    expect(location).toBe("/discover?scope=global");
    expect(feed.scopes.at(-1)).toBe("global");
    expect(host.querySelector("[data-confirm]")).toBeNull();

    // Later switches skip the warning.
    await click(button("Network"));
    expect(location).toBe("/discover");
    await click(button("Global"));
    expect(host.querySelector("[data-confirm]")).toBeNull();
    expect(location).toBe("/discover?scope=global");
  });

  it("does not trust ?scope=global before the acknowledgment", async () => {
    await render("/discover?scope=global");
    expect(feed.scopes.at(-1)).toBe("network");
    expect(host.querySelector("[data-confirm]")).not.toBeNull();
    await click(host.querySelector("[data-confirm-cancel]")!);
    expect(location).toBe("/discover");

    localStorage.setItem(DISCOVER_GLOBAL_ACK_KEY, "1");
    await act(async () => root.unmount());
    root = createRoot(host);
    await render("/discover?scope=global");
    expect(feed.scopes.at(-1)).toBe("global");
    expect(host.querySelector("[data-confirm]")).toBeNull();
  });

  it("acknowledging a shared ?scope=global link keeps Global", async () => {
    await render("/discover?scope=global");
    await click(host.querySelector("[data-confirm-ok]")!);
    expect(location).toBe("/discover?scope=global");
    expect(feed.scopes.at(-1)).toBe("global");
  });

  it("tags Global cards from outside the network, only once the graph is known", async () => {
    localStorage.setItem(DISCOVER_GLOBAL_ACK_KEY, "1");
    feed.states.global = { cards: [card("Alpha", FRIEND), card("Beta", STRANGER)] };
    await render("/discover?scope=global");
    expect(host.textContent).not.toContain("Outside your network");
    expect(feed.ensure).toHaveBeenCalledWith(VIEWER);

    feed.graph = { root: VIEWER, network: new Set([VIEWER, FRIEND]), muted: new Set() };
    feed.status = { state: "ready" };
    await act(async () => root.unmount());
    root = createRoot(host);
    await render("/discover?scope=global");
    const tagged = [...host.querySelectorAll("[data-discover-card]")]
      .filter((el) => el.textContent?.includes("Outside your network"))
      .map((el) => el.getAttribute("aria-label"));
    expect(tagged).toEqual(["View Beta"]);
  });

  it("tags nothing while the first crawl is still filling the graph", async () => {
    localStorage.setItem(DISCOVER_GLOBAL_ACK_KEY, "1");
    feed.states.global = { cards: [card("Alpha", FRIEND), card("Beta", STRANGER)] };
    feed.graph = { root: VIEWER, network: new Set([VIEWER]), muted: new Set() };
    feed.status = { state: "loading" };
    await render("/discover?scope=global");
    expect(host.querySelectorAll("[data-discover-card]")).toHaveLength(2);
    expect(host.textContent).not.toContain("Outside your network");

    // A restored snapshot is complete even while a refresh crawl runs.
    feed.status = { state: "loading", updatedAt: 1 };
    await render("/discover?scope=global");
    expect(host.textContent).toContain("Outside your network");
  });

  it("does not claim an empty network while it is still loading", async () => {
    feed.states.network = { graphLoading: true };
    await render();
    expect(host.textContent).toContain("Loading your network");
    expect(host.textContent).not.toContain("No communities yet");
  });

  it("shows recent activity as quiet text, and nothing while unknown or empty", async () => {
    feed.activity = { "cid-Alpha": Math.floor(Date.now() / 1000) - 3 * 3600, "cid-Beta": null };
    feed.states.network = { cards: [card("Alpha", FRIEND), card("Beta", FRIEND), card("Gamma", FRIEND)] };
    await render();
    const cards = [...host.querySelectorAll("[data-discover-card]")];
    expect(cards[0].textContent).toContain("Active 3h ago");
    expect(cards[0].querySelector(".badge")).toBeNull();
    expect(cards[1].textContent).not.toContain("Active");
    expect(cards[2].textContent).not.toContain("Active");
  });

  it("shows the channel count as quiet text, and nothing while unknown", async () => {
    feed.activity = { "cid-Alpha": Math.floor(Date.now() / 1000) - 120 };
    feed.channels = { "cid-Alpha": 12, "cid-Beta": 1 };
    feed.states.network = { cards: [card("Alpha", FRIEND), card("Beta", FRIEND), card("Gamma", FRIEND)] };
    await render();
    const cards = [...host.querySelectorAll("[data-discover-card]")];
    expect(cards[0].textContent).toContain("Active 2m ago");
    expect(cards[0].textContent).toContain("12 channels");
    expect(cards[0].querySelector(".badge")).toBeNull();
    expect(cards[1].textContent).toContain("1 channel");
    expect(cards[1].textContent).not.toContain("1 channels");
    expect(cards[2].textContent).not.toContain("channel");
  });

  it("pages from the scroll sentinel only while idle and not exhausted", async () => {
    const live = new Set<{ fire: () => void }>();
    vi.stubGlobal("IntersectionObserver", class {
      private callback: (entries: { isIntersecting: boolean }[]) => void;
      constructor(callback: (entries: { isIntersecting: boolean }[]) => void) { this.callback = callback; }
      observe() { live.add(this); }
      disconnect() { live.delete(this); }
      fire() { this.callback([{ isIntersecting: true }]); }
    });
    const show = () => act(async () => { for (const observer of [...live]) observer.fire(); });

    feed.states.network = { cards: [card("Alpha", FRIEND)], exhausted: true };
    await render();
    expect(live.size).toBe(0);
    feed.states.network = { cards: [card("Alpha", FRIEND)], loading: true, exhausted: false };
    await render();
    expect(live.size).toBe(0);

    feed.states.network = { cards: [card("Alpha", FRIEND)], exhausted: false };
    await render();
    await show();
    await show();
    expect(feed.loadOlder).toHaveBeenCalledTimes(1);
    // The feed grew: the sentinel re-arms and pages again while it stays visible.
    feed.states.network = { cards: [card("Alpha", FRIEND), card("Beta", FRIEND)], exhausted: false };
    await render();
    await show();
    expect(feed.loadOlder).toHaveBeenCalledTimes(2);
  });

  it("opens the Join modal with the link's host removed, or navigates once joined", async () => {
    feed.states.network = { cards: [card("Alpha", FRIEND), card("Joined", FRIEND, { joined: true })] };
    await render();
    expect(host.innerHTML).not.toContain("evil.example");
    expect(host.querySelector("a")).toBeNull();
    await click(host.querySelector('[aria-label="View Alpha"]')!);
    expect(host.querySelector("[data-join]")?.getAttribute("data-join")).toBe("naddr1alphaxxx#tokAlpha");

    await click(host.querySelector('[aria-label="Open Joined"]')!);
    expect(location).toBe("/c/cid-Joined");
  });
});
