import { afterEach, describe, expect, it, vi } from "vitest";
import { BehaviorSubject, Subject } from "rxjs";
import type { ConcordCommunity, Envelopes, Rumor } from "@applesauce/concord";

const mocks = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock("@applesauce/concord", () => ({
  Envelopes: { createIndexedDBEnvelopeDatabaseFactory: () => mocks.create },
}));
import { communityEnvelopeDatabase$, createConcordEnvelopeFactory, observePlaneRumors } from "../src/services/concord-envelopes";

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

function fixture() {
  const changes$ = new Subject<Envelopes.EnvelopeChange>();
  const database = {
    changes$,
    partitions: vi.fn().mockResolvedValue({ rows: [{ partition: "evidence", generation: "one", state: "open" }] }),
    rumors: vi.fn().mockResolvedValue({ rows: [] }),
    close: vi.fn(),
  };
  mocks.create.mockReturnValue(database);
  const disposed$ = new Subject<void>();
  const epoch$ = new BehaviorSubject(0);
  const community = {
    pubkey: "account", communityId: "community", disposed$, epoch$,
    get material() { return { root_epoch: epoch$.value }; },
  } as unknown as ConcordCommunity;
  return { changes$, database, disposed$, epoch$, community };
}

describe("application envelope inspection bridge", () => {
  it("tracks SDK-owned connections and does not let an old session unregister its replacement", () => {
    const { database, community } = fixture();
    const first = createConcordEnvelopeFactory();
    const second = createConcordEnvelopeFactory();
    const values: unknown[] = [];
    const sub = communityEnvelopeDatabase$(community).subscribe((value) => values.push(value));
    first.factory("account", "community");
    const replacement = { ...database };
    mocks.create.mockReturnValueOnce(replacement);
    second.factory("account", "community");
    first.dispose();
    expect(values.at(-1)).toBe(replacement);
    second.dispose();
    expect(values.at(-1)).toBeUndefined();
    expect(database.close).not.toHaveBeenCalled();
    sub.unsubscribe();
  });

  it("pages raw evidence, follows root epochs and tears down the active reader on disposal", async () => {
    vi.useFakeTimers();
    const { database, changes$, community, disposed$, epoch$ } = fixture();
    const factory = createConcordEnvelopeFactory();
    factory.factory("account", "community");
    const rumor = { id: "one", created_at: 1 } as Rumor;
    database.rumors.mockResolvedValueOnce({ rows: [rumor], cursor: "next" }).mockResolvedValueOnce({ rows: [] });
    const values: Rumor[][] = [];
    const sub = observePlaneRumors(community, "guestbook").subscribe((value) => values.push(value));
    try {
      await vi.advanceTimersByTimeAsync(150);
      expect(values.at(-1)).toEqual([rumor]);
      expect(database.rumors).toHaveBeenCalledWith({}, {
        partition: "evidence", generation: "one", planeType: "guestbook", epoch: 0,
      }, { limit: 200, cursor: "next" });
      epoch$.next(1);
      await vi.advanceTimersByTimeAsync(150);
      expect(database.rumors).toHaveBeenLastCalledWith({}, expect.objectContaining({ epoch: 1 }), expect.anything());
      disposed$.next();
      expect(sub.closed).toBe(true);
      expect(changes$.observed).toBe(false);
    } finally { sub.unsubscribe(); factory.dispose(); }
  });

  it("keeps inspection subscribed after a failed read rather than taking down the app", async () => {
    vi.useFakeTimers();
    const { database, changes$, community } = fixture();
    const factory = createConcordEnvelopeFactory();
    factory.factory("account", "community");
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    database.partitions.mockRejectedValueOnce(new Error("partition changed"));
    const values: Rumor[][] = [];
    const sub = observePlaneRumors(community, "control").subscribe((value) => values.push(value));
    try {
      await vi.advanceTimersByTimeAsync(150);
      expect(warning).toHaveBeenCalled();
      changes$.next({ type: "inserted", partition: "evidence" });
      await vi.advanceTimersByTimeAsync(150);
      expect(values).toEqual([[]]);
      expect(sub.closed).toBe(false);
    } finally { sub.unsubscribe(); factory.dispose(); }
  });
});
