import type { ConcordClient } from "@applesauce/concord";
import { BehaviorSubject, of, Subject } from "rxjs";
import { afterEach, describe, expect, it, vi } from "vitest";

const database = {
  changes$: new Subject<{ type: string; partition: string; wrapIds: string[] }>(),
  envelopes: vi.fn(async ({ wrapIds }: { wrapIds: string[] }) => ({
    rows: wrapIds.map((id) => ({ rumor: { id, kind: 1 }, plane: { type: "channel", channelId: "channel" } })),
  })),
};
vi.mock("../src/services/concord-envelopes", () => ({
  communityEnvelopeDatabase$: () => of(database),
}));

import { observeConcordSync, syncActivity$ } from "../src/services/concord-sync-activity";

afterEach(() => vi.useRealTimers());

describe("received-event activity", () => {
  it("keeps a bounded event journal without subscribing to diagnostic or receiver error streams", async () => {
    vi.useFakeTimers();
    const disposed$ = new Subject<void>();
    const community = { material: { community_id: "community" }, disposed$ };
    const diagnostics$ = new Subject();
    const receiverErrors$ = new Subject();
    const communities$ = new BehaviorSubject([community]);
    const client = {
      communities$, diagnostics$, getCommunity: () => community,
      giftWrapReceiver: { errors$: receiverErrors$ },
    } as unknown as ConcordClient;
    const stop = observeConcordSync(client);
    let latest: unknown;
    const subscription = syncActivity$(client, "community").subscribe((value) => { latest = value; });
    try {
      expect(diagnostics$.observed).toBe(false);
      expect(receiverErrors$.observed).toBe(false);
      for (let i = 0; i < 25; i++) database.changes$.next({
        type: "inserted", partition: "channels", wrapIds: [`event-${i}`],
      });
      await vi.advanceTimersByTimeAsync(150);
      expect(latest).toMatchObject({
        events: expect.arrayContaining([{ id: "event-24", kind: 1, source: "channel", observedAt: expect.any(Number) }]),
      });
      expect((latest as { events: unknown[] }).events).toHaveLength(20);
      expect(latest).not.toHaveProperty("issues");
      communities$.next([]);
      await vi.advanceTimersByTimeAsync(150);
      expect(latest).toEqual({ events: [] });
      expect(database.changes$.observed).toBe(false);
    } finally {
      subscription.unsubscribe();
      stop();
    }
  });
});
