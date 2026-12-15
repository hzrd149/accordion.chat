// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { SEARCH_PAGE_STEPS, useAutoPage } from "./use-auto-page";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** A controllable IntersectionObserver: `live` holds the observers still connected. */
class FakeObserver {
  static live = new Set<FakeObserver>();
  private callback: (entries: { isIntersecting: boolean }[]) => void;
  constructor(callback: (entries: { isIntersecting: boolean }[]) => void) { this.callback = callback; }
  observe() { FakeObserver.live.add(this); }
  disconnect() { FakeObserver.live.delete(this); }
  fire(isIntersecting = true) { this.callback([{ isIntersecting }]); }
}

/** Shows the sentinel: every connected observer reports it intersecting. */
const show = () => act(() => { for (const observer of [...FakeObserver.live]) observer.fire(); });

interface Props { loading?: boolean; exhausted?: boolean; query?: string; rearm?: unknown }

let root: Root;
let container: HTMLDivElement;
const loadOlder = vi.fn();

function Probe({ loading = false, exhausted = false, query = "", rearm = 0 }: Props) {
  const { scroller, sentinel } = useAutoPage({ loadOlder, loading, exhausted, query, rearm });
  return createElement("div", { ref: scroller }, createElement("div", { ref: sentinel }));
}
const render = (props: Props = {}) => act(() => root.render(createElement(Probe, props)));

beforeEach(() => {
  vi.stubGlobal("IntersectionObserver", FakeObserver);
  FakeObserver.live.clear();
  loadOlder.mockClear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("useAutoPage", () => {
  it("pages once per arming and re-arms when the feed changes", () => {
    render();
    show();
    show();
    expect(loadOlder).toHaveBeenCalledTimes(1);
    render({ rearm: 1 });
    show();
    expect(loadOlder).toHaveBeenCalledTimes(2);
  });

  it("ignores a sentinel that is not intersecting", () => {
    render();
    act(() => { for (const observer of [...FakeObserver.live]) observer.fire(false); });
    expect(loadOlder).not.toHaveBeenCalled();
  });

  it("stays disarmed while loading or exhausted", () => {
    render({ loading: true });
    expect(FakeObserver.live.size).toBe(0);
    render({ loading: false, exhausted: true });
    expect(FakeObserver.live.size).toBe(0);
    render({ loading: false, exhausted: false });
    show();
    expect(loadOlder).toHaveBeenCalledTimes(1);
  });

  it("caps automatic paging per search query and resets the cap for a new query", () => {
    let rearm = 0;
    render({ query: "nothing" });
    for (let step = 0; step < SEARCH_PAGE_STEPS + 3; step++) {
      show();
      render({ query: "nothing", rearm: ++rearm });
    }
    expect(loadOlder).toHaveBeenCalledTimes(SEARCH_PAGE_STEPS);
    expect(FakeObserver.live.size).toBe(0);

    render({ query: "other", rearm });
    show();
    expect(loadOlder).toHaveBeenCalledTimes(SEARCH_PAGE_STEPS + 1);

    render({ query: "", rearm: ++rearm });
    for (let step = 0; step < SEARCH_PAGE_STEPS + 2; step++) {
      show();
      render({ query: "", rearm: ++rearm });
    }
    expect(loadOlder).toHaveBeenCalledTimes(2 * SEARCH_PAGE_STEPS + 3);
  });
});
