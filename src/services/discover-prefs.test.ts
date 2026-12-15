// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from "vitest";
import { DISCOVER_GLOBAL_ACK_EVENT, DISCOVER_GLOBAL_ACK_KEY, getDiscoverGlobalAck, setDiscoverGlobalAck } from "./discover-prefs";

beforeEach(() => localStorage.clear());

it("defaults to unacknowledged", () => {
  expect(getDiscoverGlobalAck()).toBe(false);
});

it("persists, clears and announces the acknowledgment", () => {
  const listener = vi.fn();
  window.addEventListener(DISCOVER_GLOBAL_ACK_EVENT, listener);
  setDiscoverGlobalAck(true);
  expect(localStorage.getItem(DISCOVER_GLOBAL_ACK_KEY)).toBe("1");
  expect(getDiscoverGlobalAck()).toBe(true);
  setDiscoverGlobalAck(false);
  expect(localStorage.getItem(DISCOVER_GLOBAL_ACK_KEY)).toBeNull();
  expect(getDiscoverGlobalAck()).toBe(false);
  expect(listener).toHaveBeenCalledTimes(2);
  window.removeEventListener(DISCOVER_GLOBAL_ACK_EVENT, listener);
});

it("reads only the exact stored flag", () => {
  localStorage.setItem(DISCOVER_GLOBAL_ACK_KEY, "true");
  expect(getDiscoverGlobalAck()).toBe(false);
});

it("keeps the acknowledgment for the page when storage is unavailable", () => {
  const spy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("blocked"); });
  const get = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("blocked"); });
  try {
    setDiscoverGlobalAck(true);
    expect(getDiscoverGlobalAck()).toBe(true);
  } finally {
    spy.mockRestore();
    get.mockRestore();
  }
  setDiscoverGlobalAck(false);
});

it("keeps the acknowledgment for the page when only writes fail", () => {
  const set = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("quota"); });
  const remove = vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => { throw new Error("quota"); });
  try {
    setDiscoverGlobalAck(true);
    expect(localStorage.getItem(DISCOVER_GLOBAL_ACK_KEY)).toBeNull();
    expect(getDiscoverGlobalAck()).toBe(true);
    setDiscoverGlobalAck(false);
    expect(getDiscoverGlobalAck()).toBe(false);
  } finally {
    set.mockRestore();
    remove.mockRestore();
  }
  setDiscoverGlobalAck(false);
  expect(getDiscoverGlobalAck()).toBe(false);
});
