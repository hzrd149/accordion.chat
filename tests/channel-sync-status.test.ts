import type { ConcordChannelSyncStatus, ConcordCommunity } from "@applesauce/concord";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { BehaviorSubject, of } from "rxjs";
import type { Observable } from "rxjs";
import { expect, it, vi } from "vitest";

vi.mock("applesauce-react/hooks", () => ({
  use$: (source: Observable<unknown> | (() => Observable<unknown> | undefined) | undefined) => {
    let value: unknown;
    const subscription = (typeof source === "function" ? source() : source)?.subscribe((next) => { value = next; });
    subscription?.unsubscribe();
    return value;
  },
}));
vi.mock("../src/nostr", () => ({ pool: { status$: of({}) } }));
vi.mock("../src/components/ServerInfo", () => ({ RelayInfo: () => null }));
vi.mock("../src/components/ConcordDataCoverage", () => ({ ConcordDataCoverage: () => null }));

import { ChannelSync } from "../src/views/synchronization";

const policy = { current: true, live: true, history: true, priority: "background" as const };

it("shows each channel's priority and lanes without changing its policy", () => {
  const setSync = vi.fn();
  const resetSync = vi.fn();
  const channel = (id: string, status: ConcordChannelSyncStatus) =>
    ({ id, syncStatus$: new BehaviorSubject(status), setSync, resetSync });
  const community = {
    channels$: of([
      channel("open", { policy: { ...policy, priority: "foreground" }, current: "settled", live: "opened", history: "idle", gaps: false }),
      channel("slow", { policy, current: "incomplete", live: "stopped", history: "incomplete", gaps: true }),
    ]),
  } as unknown as ConcordCommunity;
  const html = renderToStaticMarkup(createElement(ChannelSync, { community, names: new Map([["open", "general"], ["slow", "tasks"]]) }));

  expect(html).toContain("#general");
  expect(html).toContain("Foreground");
  expect(html).toContain("Read finished");
  expect(html).toContain("Subscription open");
  expect(html).not.toMatch(/fully synchron/i);
  expect(html).toContain("Background");
  expect(html.match(/badge-warning[^>]*>Incomplete</g)).toHaveLength(2);
  expect(html).toMatch(/badge-warning[^>]*>Stopped</);
  expect(html).toContain("May have gaps");
  expect(setSync).not.toHaveBeenCalled();
  expect(resetSync).not.toHaveBeenCalled();
});
