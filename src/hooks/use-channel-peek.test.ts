// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement, act, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { EMPTY, of } from "rxjs";

const TTL = vi.hoisted(() => 10 * 60 * 1000);
const channelPeek$ = vi.hoisted(() => vi.fn());
vi.mock("../services/channel-peek", () => ({ channelPeek$, PEEK_TTL_MS: TTL }));

const { PEEK_DWELL_MS, resetInViewObserver, useChannelPeek, useInView } = await import("./use-channel-peek");
type PeekCard = import("../services/channel-peek").PeekCard;

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const CARD = { cid: "c".repeat(64), bundle: { root_epoch: 1 } } as unknown as PeekCard;
let root: Root;
let container: HTMLDivElement;
let shown: unknown;

function Probe({ visible, card = CARD }: { visible: boolean; card?: PeekCard }) {
  shown = useChannelPeek(card, visible);
  return null;
}
const render = (visible: boolean, card?: PeekCard) => act(() => root.render(createElement(Probe, { visible, card })));
const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

beforeEach(() => {
  vi.useFakeTimers();
  channelPeek$.mockReset().mockReturnValue(of({ count: 3 }));
  shown = undefined;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

describe("useChannelPeek", () => {
  it("requests nothing while the card is not visible", async () => {
    render(false);
    await wait(10 * PEEK_DWELL_MS);
    expect(channelPeek$).not.toHaveBeenCalled();
    expect(shown).toBeUndefined();
  });

  it("requests only after the card stays visible for the dwell", async () => {
    render(true);
    await wait(PEEK_DWELL_MS - 1);
    expect(channelPeek$).not.toHaveBeenCalled();
    await wait(1);
    expect(channelPeek$).toHaveBeenCalledTimes(1);
    expect(shown).toEqual({ count: 3 });
  });

  it("does not request when the card scrolls away before the dwell", async () => {
    render(true);
    await wait(PEEK_DWELL_MS - 1);
    render(false);
    await wait(10 * PEEK_DWELL_MS);
    expect(channelPeek$).not.toHaveBeenCalled();
  });

  it("does not request when unmounted during the dwell", async () => {
    render(true);
    await wait(PEEK_DWELL_MS - 1);
    act(() => root.unmount());
    root = createRoot(container);
    await wait(10 * PEEK_DWELL_MS);
    expect(channelPeek$).not.toHaveBeenCalled();
  });

  it("re-arms after the TTL only when the card is visible again, keeping the last answer", async () => {
    render(true);
    await wait(PEEK_DWELL_MS);
    channelPeek$.mockReturnValue(of({ count: 5 }));
    // Visible all along: no refresh, even past the TTL.
    await wait(TTL + PEEK_DWELL_MS);
    expect(channelPeek$).toHaveBeenCalledTimes(1);
    render(false);
    expect(shown).toEqual({ count: 3 });
    render(true);
    await wait(PEEK_DWELL_MS);
    expect(channelPeek$).toHaveBeenCalledTimes(2);
    expect(shown).toEqual({ count: 5 });
  });

  it("does not re-arm when shown again within the TTL", async () => {
    render(true);
    await wait(PEEK_DWELL_MS);
    render(false);
    render(true);
    await wait(10 * PEEK_DWELL_MS);
    expect(channelPeek$).toHaveBeenCalledTimes(1);
  });

  it("waits out the TTL after a peek that learned nothing", async () => {
    channelPeek$.mockReturnValue(EMPTY);
    render(true);
    await wait(PEEK_DWELL_MS);
    await wait(10 * PEEK_DWELL_MS);
    expect(channelPeek$).toHaveBeenCalledTimes(1);
    expect(shown).toBeUndefined();
  });

  it("keeps the last answer through a failed refresh", async () => {
    render(true);
    await wait(PEEK_DWELL_MS);
    channelPeek$.mockReturnValue(EMPTY);
    await wait(TTL);
    render(false);
    render(true);
    await wait(PEEK_DWELL_MS);
    expect(channelPeek$).toHaveBeenCalledTimes(2);
    expect(shown).toEqual({ count: 3 });
  });

  it("does not show a peek for a bundle with another control_pk", async () => {
    const withPk = (pk: string) => ({ ...CARD, bundle: { ...CARD.bundle, control_pk: pk } }) as unknown as PeekCard;
    render(true, withPk("a".repeat(64)));
    await wait(PEEK_DWELL_MS);
    expect(shown).toEqual({ count: 3 });
    channelPeek$.mockReturnValue(EMPTY);
    render(true, withPk("b".repeat(64)));
    expect(shown).toBeUndefined();
    await wait(PEEK_DWELL_MS);
    expect(channelPeek$).toHaveBeenCalledTimes(2);
    expect(shown).toBeUndefined();
  });
});

describe("useInView", () => {
  type Callback = (entries: Partial<IntersectionObserverEntry>[]) => void;
  const instances: { callback: Callback; observed: Set<Element> }[] = [];
  class FakeObserver {
    observed = new Set<Element>();
    callback: Callback;
    constructor(callback: Callback) {
      this.callback = callback;
      instances.push(this);
    }
    observe(element: Element) { this.observed.add(element); }
    unobserve(element: Element) { this.observed.delete(element); }
    disconnect() { this.observed.clear(); }
  }
  const seen: Record<string, boolean> = {};

  function Watched({ id }: { id: string }) {
    const ref = useRef<HTMLDivElement>(null);
    seen[id] = useInView(ref);
    return createElement("div", { ref, id });
  }

  beforeEach(() => {
    instances.length = 0;
    vi.stubGlobal("IntersectionObserver", FakeObserver);
    resetInViewObserver();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    resetInViewObserver();
  });

  it("shares one observer and routes each entry to its own element", () => {
    act(() => root.render(createElement("div", null, createElement(Watched, { id: "a" }), createElement(Watched, { id: "b" }))));
    expect(instances).toHaveLength(1);
    const [observer] = instances;
    expect(observer.observed.size).toBe(2);
    const a = container.querySelector("#a")!;
    const b = container.querySelector("#b")!;
    act(() => observer.callback([{ target: a, isIntersecting: true }]));
    expect(seen).toEqual({ a: true, b: false });
    act(() => observer.callback([{ target: b, isIntersecting: true }, { target: a, isIntersecting: false }]));
    expect(seen).toEqual({ a: false, b: true });
  });

  it("stops observing an unmounted element", () => {
    act(() => root.render(createElement(Watched, { id: "a" })));
    const [observer] = instances;
    act(() => root.render(createElement("div")));
    expect(observer.observed.size).toBe(0);
  });
});
