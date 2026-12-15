// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement, act, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { EMPTY, NEVER, Observable, of } from "rxjs";

const activity$ = vi.hoisted(() => vi.fn());
const TTL = vi.hoisted(() => 5 * 60 * 1000);
const channelPeek$ = vi.hoisted(() => vi.fn());
vi.mock("../services/discover-signals", () => ({
  activity$,
  ACTIVITY_TTL_MS: TTL,
  activityKey: (card: { cid: string; bundle: { root_epoch: number } }, ids?: readonly string[]) =>
    `${card.cid}:${card.bundle.root_epoch}${ids ? ":channels" : ""}`,
}));
vi.mock("../services/channel-peek", () => ({ channelPeek$, PEEK_TTL_MS: TTL }));

const { ACTIVITY_DWELL_MS, resetInViewObserver, useCardActivity, useCardSignals, useChannelPeek, useInView } = await import("./use-card-activity");
type SignalCard = import("../services/discover-signals").SignalCard;

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const CARD = { cid: "c".repeat(64), bundle: { root_epoch: 1 } } as unknown as SignalCard;
let root: Root;
let container: HTMLDivElement;
let shown: unknown;

function Probe({ visible }: { visible: boolean }) {
  shown = useCardActivity(CARD, visible);
  return null;
}
const render = (visible: boolean) => act(() => root.render(createElement(Probe, { visible })));
const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

beforeEach(() => {
  vi.useFakeTimers();
  activity$.mockReset().mockReturnValue(of(1234));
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

describe("useCardActivity", () => {
  it("requests nothing while the card is not visible", async () => {
    render(false);
    await wait(10 * ACTIVITY_DWELL_MS);
    expect(activity$).not.toHaveBeenCalled();
    expect(shown).toBeUndefined();
  });

  it("requests only after the card stays visible for the dwell", async () => {
    render(true);
    await wait(ACTIVITY_DWELL_MS - 1);
    expect(activity$).not.toHaveBeenCalled();
    await wait(1);
    expect(activity$).toHaveBeenCalledTimes(1);
    expect(shown).toBe(1234);
  });

  it("does not request when the card scrolls away before the dwell", async () => {
    render(true);
    await wait(ACTIVITY_DWELL_MS - 1);
    render(false);
    await wait(10 * ACTIVITY_DWELL_MS);
    expect(activity$).not.toHaveBeenCalled();
  });

  it("does not request when unmounted during the dwell", async () => {
    render(true);
    await wait(ACTIVITY_DWELL_MS - 1);
    act(() => root.unmount());
    root = createRoot(container);
    await wait(10 * ACTIVITY_DWELL_MS);
    expect(activity$).not.toHaveBeenCalled();
  });

  it("re-arms after the TTL only when the card is visible again, keeping the last answer", async () => {
    render(true);
    await wait(ACTIVITY_DWELL_MS);
    expect(activity$).toHaveBeenCalledTimes(1);
    activity$.mockReturnValue(of(5678));
    // Visible all along: no refresh, even past the TTL.
    await wait(TTL + ACTIVITY_DWELL_MS);
    expect(activity$).toHaveBeenCalledTimes(1);
    // Hidden and shown again once the answer is older than the TTL.
    render(false);
    expect(shown).toBe(1234);
    render(true);
    await wait(ACTIVITY_DWELL_MS);
    expect(activity$).toHaveBeenCalledTimes(2);
    expect(shown).toBe(5678);
  });

  it("does not re-arm when shown again within the TTL", async () => {
    render(true);
    await wait(ACTIVITY_DWELL_MS);
    render(false);
    render(true);
    await wait(10 * ACTIVITY_DWELL_MS);
    expect(activity$).toHaveBeenCalledTimes(1);
  });

  it("re-arms after a probe that learned nothing, while visible", async () => {
    activity$.mockReturnValueOnce(EMPTY).mockReturnValueOnce(NEVER as Observable<number>);
    render(true);
    await wait(ACTIVITY_DWELL_MS);
    expect(activity$).toHaveBeenCalledTimes(1);
    expect(shown).toBeUndefined();
    // The service holds the retry back by its own backoff; the hook just stays subscribed.
    await wait(ACTIVITY_DWELL_MS);
    expect(activity$).toHaveBeenCalledTimes(2);
    await wait(10 * ACTIVITY_DWELL_MS);
    expect(activity$).toHaveBeenCalledTimes(2);
  });

  it("drops a pending retry when the card scrolls away", async () => {
    let unsubscribed = 0;
    const waiting = new Observable<number>(() => () => { unsubscribed++; });
    activity$.mockReturnValueOnce(EMPTY).mockReturnValueOnce(waiting);
    render(true);
    await wait(ACTIVITY_DWELL_MS);
    await wait(ACTIVITY_DWELL_MS);
    expect(activity$).toHaveBeenCalledTimes(2);
    render(false);
    expect(unsubscribed).toBe(1);
  });
});

describe("useCardSignals", () => {
  let signals: { activity?: unknown; channels?: number } = {};
  function Card() {
    signals = useCardSignals(CARD as never, true);
    return null;
  }

  it("shows the channel count and re-probes activity with the peek's public ids, keeping the first answer meanwhile", async () => {
    channelPeek$.mockReset().mockReturnValue(of({ count: 3, publicIds: ["p1", "p2"] }));
    activity$.mockImplementation((_card: unknown, ids?: string[]) => of(ids ? 999 : 1234));
    act(() => root.render(createElement(Card)));
    await wait(ACTIVITY_DWELL_MS);
    expect(signals.channels).toBe(3);
    expect(activity$).toHaveBeenCalledTimes(1);
    expect(activity$.mock.calls[0][1]).toBeUndefined();
    expect(signals.activity).toBe(1234);
    await wait(ACTIVITY_DWELL_MS);
    expect(activity$).toHaveBeenCalledTimes(2);
    expect(activity$.mock.calls[1][1]).toEqual(["p1", "p2"]);
    expect(signals.activity).toBe(999);
  });

  it("hides the count and keeps the bundle-only activity when the peek learns nothing", async () => {
    channelPeek$.mockReset().mockReturnValue(EMPTY);
    act(() => root.render(createElement(Card)));
    await wait(ACTIVITY_DWELL_MS);
    await wait(10 * ACTIVITY_DWELL_MS);
    expect(signals.channels).toBeUndefined();
    expect(signals.activity).toBe(1234);
    expect(activity$).toHaveBeenCalledTimes(1);
    // A failed peek waits out its TTL instead of retrying while visible.
    expect(channelPeek$).toHaveBeenCalledTimes(1);
  });
});

describe("answers across keys", () => {
  let value: unknown;
  function Activity({ card, ids }: { card: SignalCard; ids?: string[] }) {
    value = useCardActivity(card, true, ids);
    return null;
  }
  function Peek({ card }: { card: SignalCard }) {
    value = useChannelPeek(card as never, true);
    return null;
  }
  const other = { cid: "d".repeat(64), bundle: { root_epoch: 1 } } as unknown as SignalCard;

  it("does not show one card's activity for another, pending or failed", async () => {
    act(() => root.render(createElement(Activity, { card: CARD })));
    await wait(ACTIVITY_DWELL_MS);
    expect(value).toBe(1234);
    activity$.mockReturnValue(EMPTY);
    act(() => root.render(createElement(Activity, { card: other })));
    expect(value).toBeUndefined();
    await wait(ACTIVITY_DWELL_MS);
    expect(activity$).toHaveBeenCalledTimes(2);
    expect(value).toBeUndefined();
  });

  it("keeps the bundle-only answer through a failed refined probe, which only adds addresses", async () => {
    act(() => root.render(createElement(Activity, { card: CARD })));
    await wait(ACTIVITY_DWELL_MS);
    activity$.mockReturnValue(EMPTY);
    act(() => root.render(createElement(Activity, { card: CARD, ids: ["p1"] })));
    await wait(ACTIVITY_DWELL_MS);
    expect(activity$).toHaveBeenCalledTimes(2);
    expect(value).toBe(1234);
  });

  it("does not carry a refined answer back to the bundle-only key", async () => {
    activity$.mockReturnValue(of(999));
    act(() => root.render(createElement(Activity, { card: CARD, ids: ["p1"] })));
    await wait(ACTIVITY_DWELL_MS);
    expect(value).toBe(999);
    activity$.mockReturnValue(EMPTY);
    act(() => root.render(createElement(Activity, { card: CARD })));
    expect(value).toBeUndefined();
    await wait(ACTIVITY_DWELL_MS);
    expect(value).toBeUndefined();
  });

  it("does not show a peek for a bundle with another control_pk", async () => {
    channelPeek$.mockReset().mockReturnValue(of({ count: 3, publicIds: [] }));
    const withPk = (pk: string) => ({ ...CARD, bundle: { ...CARD.bundle, control_pk: pk } }) as unknown as SignalCard;
    act(() => root.render(createElement(Peek, { card: withPk("a".repeat(64)) })));
    await wait(ACTIVITY_DWELL_MS);
    expect(value).toEqual({ count: 3, publicIds: [] });
    channelPeek$.mockReturnValue(EMPTY);
    act(() => root.render(createElement(Peek, { card: withPk("b".repeat(64)) })));
    expect(value).toBeUndefined();
    await wait(ACTIVITY_DWELL_MS);
    expect(channelPeek$).toHaveBeenCalledTimes(2);
    expect(value).toBeUndefined();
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
