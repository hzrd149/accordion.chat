// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { of } from "rxjs";

const activity$ = vi.hoisted(() => vi.fn());
vi.mock("../services/discover-signals", () => ({ activity$ }));

const { ACTIVITY_DWELL_MS, useCardActivity } = await import("./use-card-activity");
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
});
