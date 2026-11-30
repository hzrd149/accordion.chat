import { BehaviorSubject, Observable } from "rxjs";
import { describe, expect, it } from "vitest";
import { PagedFeed, type MessageCoordinate, type MessagePage } from "./paged-feed";

interface Row { id: string; text?: string }
const coordinate = (id: string): MessageCoordinate => ({ id, ms: Number(id) });
const page = (ids: string[], next?: string): MessagePage<Row> => ({
  rows: ids.map((id) => ({ id })), complete: !next, next: next ? coordinate(next) : undefined,
});
const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };

function fixture() {
  const reads: Array<string | undefined> = [];
  const sources = new Map<string | undefined, BehaviorSubject<MessagePage<Row>>>();
  let active = 0;
  const feed = new PagedFeed<Row>((before) => {
    reads.push(before?.id);
    let source = sources.get(before?.id);
    if (!source) {
      source = new BehaviorSubject<MessagePage<Row>>({ rows: [], provisional: true, complete: false });
      sources.set(before?.id, source);
    }
    return new Observable((subscriber) => {
      active++;
      const subscription = source.subscribe(subscriber);
      return () => { active--; subscription.unsubscribe(); };
    });
  }, (row) => row.id, (row) => coordinate(row.id));
  feed.start();
  return { feed, sources, reads, active: () => active };
}

describe("channel page feed", () => {
  it("paginates thousands of messages without increasing the SDK window size", async () => {
    const all = Array.from({ length: 2050 }, (_, index) => ({ id: String(2050 - index) }));
    let active = 0;
    const feed = new PagedFeed<Row>((before) => new Observable((subscriber) => {
      active++;
      const start = before ? all.findIndex((row) => row.id === before.id) + 1 : 0;
      const rows = all.slice(start, start + 50);
      const more = start + rows.length < all.length;
      subscriber.next({ rows, complete: !more, next: more ? coordinate(rows.at(-1)!.id) : undefined });
      return () => { active--; };
    }), (row) => row.id, (row) => coordinate(row.id));
    feed.start();
    await flush();
    expect(feed.state$.value.rows).toHaveLength(50);
    for (let i = 0; i < 40; i++) { feed.loadOlder(); await flush(); }
    expect(feed.state$.value.rows).toEqual(all);
    expect(feed.state$.value.localEnd).toBe(true);
    feed.dispose();
    expect(active).toBe(0);
  });

  it("deduplicates overlap, serializes loads and applies deletion/edit updates", async () => {
    const f = fixture();
    f.sources.get(undefined)!.next(page(["5", "4"], "4"));
    await flush();
    f.feed.loadOlder();
    f.feed.loadOlder();
    expect(f.reads).toEqual([undefined, "4"]);
    f.sources.get("4")!.next(page(["4", "3", "2"]));
    await flush();
    expect(f.feed.state$.value.rows.map((row) => row.id)).toEqual(["5", "4", "3", "2"]);
    f.sources.get("4")!.next({ rows: [{ id: "3", text: "edited" }], complete: true });
    await flush();
    expect(f.feed.state$.value.rows).toEqual([{ id: "5" }, { id: "4" }, { id: "3", text: "edited" }]);
    f.feed.dispose();
  });

  it("rebinds older pages when new arrivals move the live boundary, avoiding gaps", async () => {
    const f = fixture();
    f.sources.get(undefined)!.next(page(["5", "4"], "4"));
    await flush();
    f.feed.loadOlder();
    f.sources.get("4")!.next(page(["3", "2"]));
    await flush();
    f.sources.get(undefined)!.next(page(["6", "5"], "5"));
    await flush();
    expect(f.reads).toEqual([undefined, "4", "5"]);
    expect(f.feed.state$.value.loading).toBe(true);
    f.sources.get("5")!.next(page(["4", "3"], "3"));
    await flush();
    f.sources.get("3")!.next(page(["2"]));
    await flush();
    expect(f.feed.state$.value.rows.map((row) => row.id)).toEqual(["6", "5", "4", "3", "2"]);
    expect(f.active()).toBe(3);
    f.feed.dispose();
  });

  it("continues through empty sparse pages and observes new historical arrivals at local end", async () => {
    const f = fixture();
    f.sources.get(undefined)!.next(page([], "5"));
    await flush();
    f.feed.loadOlder();
    f.sources.get("5")!.next(page(["3"]));
    await flush();
    expect(f.feed.state$.value.localEnd).toBe(true);
    f.sources.get("5")!.next(page(["3", "2"], "2"));
    await flush();
    expect(f.feed.state$.value.localEnd).toBe(false);
    f.feed.loadOlder();
    expect(f.reads).toEqual([undefined, "5", "2"]);
    f.feed.dispose();
  });

  it("withdraws provisional rows, rejects non-advancing cursors, and releases all subscriptions", async () => {
    const f = fixture();
    f.sources.get(undefined)!.next(page(["5"], "5"));
    await flush();
    f.feed.loadOlder();
    f.sources.get("5")!.next(page(["4"], "5"));
    await flush();
    expect(f.feed.state$.value.error).toContain("did not advance");
    f.sources.get(undefined)!.next({ rows: [], complete: false, provisional: true });
    await flush();
    expect(f.feed.state$.value.rows).toEqual([]);
    f.feed.dispose();
    expect(f.active()).toBe(0);
  });

  it("retries a failed page without discarding the preceding page", async () => {
    const f = fixture();
    f.sources.get(undefined)!.next(page(["5"], "5"));
    await flush();
    f.feed.loadOlder();
    f.sources.get("5")!.error(new Error("Storage unavailable"));
    await flush();
    expect(f.feed.state$.value.error).toBe("Storage unavailable");
    expect(f.feed.state$.value.rows).toEqual([{ id: "5" }]);
    f.sources.set("5", new BehaviorSubject(page(["4"])));
    f.feed.retry();
    await flush();
    expect(f.feed.state$.value.error).toBeUndefined();
    expect(f.feed.state$.value.rows).toEqual([{ id: "5" }, { id: "4" }]);
    f.feed.dispose();
  });

  it("seeks directly to old history and can return to the live latest window", async () => {
    const f = fixture();
    f.sources.get(undefined)!.next(page(["5000"], "5000"));
    await flush();
    f.feed.seek({ ms: 2, id: "" });
    f.sources.get("")!.next(page(["2", "1"]));
    await flush();
    expect(f.reads).toEqual([undefined, ""]);
    expect(f.feed.state$.value.anchored).toBe(true);
    expect(f.feed.state$.value.rows).toEqual([{ id: "2" }, { id: "1" }]);
    expect(f.active()).toBe(1);
    f.feed.latest();
    await flush();
    expect(f.feed.state$.value.rows).toEqual([{ id: "5000" }]);
    expect(f.feed.state$.value.anchored).toBe(false);
    f.feed.dispose();
  });

  it("accepts advancing cursors within the same millisecond", async () => {
    const f = fixture();
    f.sources.get(undefined)!.next({ ...page(["5"]), complete: false, next: { ms: 5, id: "a" } });
    await flush();
    f.feed.loadOlder();
    f.sources.get("a")!.next({ ...page(["4"]), complete: false, next: { ms: 5, id: "b" } });
    await flush();
    expect(f.feed.state$.value.error).toBeUndefined();
    f.feed.dispose();
  });
});
