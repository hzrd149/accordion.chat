// @vitest-environment jsdom
// useCardActivity over the real signal service: only the relay pool is faked.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { EMPTY } from "rxjs";
import { toHex } from "../helpers/bytes";

const pool = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("../nostr", () => ({ pool, eventStore: {} }));
vi.mock("../services/channel-peek", () => ({ channelPeek$: () => EMPTY, PEEK_TTL_MS: 1 }));

const { ACTIVITY_DWELL_MS, useCardActivity } = await import("./use-card-activity");
const { ACTIVITY_BATCH_MS } = await import("../services/discover-signals");
type SignalCard = import("../services/discover-signals").SignalCard;

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const hex = () => toHex(crypto.getRandomValues(new Uint8Array(32)));
const card = (): SignalCard => {
  const cid = hex();
  return { cid, bundle: { community_id: cid, community_root: hex(), root_epoch: 1, channels: [], relays: ["wss://a.test"] } as unknown as SignalCard["bundle"] };
};

let root: Root;
let container: HTMLDivElement;
function Probe({ card: c }: { card: SignalCard }) {
  useCardActivity(c, true);
  return null;
}

beforeEach(() => {
  vi.useFakeTimers();
  pool.request.mockReset().mockReturnValue(EMPTY);
  container = document.createElement("div");
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
});

describe("useCardActivity with the signal service", () => {
  it("never requests when the card unmounts after arming but before the batch flush", async () => {
    act(() => root.render(createElement(Probe, { card: card() })));
    await act(() => vi.advanceTimersByTimeAsync(ACTIVITY_DWELL_MS));
    act(() => root.unmount());
    root = createRoot(container);
    await act(() => vi.advanceTimersByTimeAsync(10 * ACTIVITY_BATCH_MS));
    expect(pool.request).not.toHaveBeenCalled();
  });

  it("requests once the batch flushes while mounted", async () => {
    act(() => root.render(createElement(Probe, { card: card() })));
    await act(() => vi.advanceTimersByTimeAsync(ACTIVITY_DWELL_MS));
    await act(() => vi.advanceTimersByTimeAsync(ACTIVITY_BATCH_MS));
    expect(pool.request).toHaveBeenCalledTimes(1);
  });
});
