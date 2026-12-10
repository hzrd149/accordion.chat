import { expect, it } from "vitest";
import type { ConcordChannelSyncStatus } from "@applesauce/concord";
import { isChannelSyncing } from "../src/hooks/use-channel-syncing";

const status = (current: ConcordChannelSyncStatus["current"], history: ConcordChannelSyncStatus["history"]): ConcordChannelSyncStatus => ({
  policy: { current: true, live: true, history: true, priority: "background" }, current, live: "opened", history, gaps: false,
});

it("spins only while a current or history read is running", () => {
  expect(isChannelSyncing(status("running", "idle"))).toBe(true);
  expect(isChannelSyncing(status("settled", "running"))).toBe(true);
  for (const lane of ["disabled", "idle", "queued", "settled", "incomplete"] as const) {
    expect(isChannelSyncing(status(lane, lane))).toBe(false);
  }
  expect(isChannelSyncing(undefined)).toBe(false);
});
