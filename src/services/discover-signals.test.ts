import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Observable, type Subscription } from "rxjs";
import { matchFilter, type Filter, type NostrEvent } from "applesauce-core/helpers";
import { STOCK_RELAYS } from "@applesauce/concord/helpers";
import { toHex } from "../helpers/bytes";
import { streamAuthors } from "../helpers/discover";

const store = vi.hoisted(() => ({ add: vi.fn(), insert: vi.fn(), update: vi.fn() }));
const sharedPool = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("../nostr", () => ({ pool: sharedPool, eventStore: store }));

const { activity$: sharedActivity$, activityRelays, createDiscoverSignals, ACTIVITY_BATCH_MS, ACTIVITY_RETRY_MS, ACTIVITY_TTL_MS } =
  await import("./discover-signals");
type SignalCard = import("./discover-signals").SignalCard;
type Activity = import("./discover-signals").Activity;

const NOW = 1_800_000_000;
const RELAY_A = "wss://a.test/";
const RELAY_B = "wss://b.test/";
const hex = () => toHex(crypto.getRandomValues(new Uint8Array(32)));
let counter = 0;

function card(relays: string[] = [RELAY_A], epoch = 1): SignalCard {
  return {
    cid: "",
    bundle: { community_id: hex(), community_root: hex(), root_epoch: epoch, channels: [], relays } as unknown as SignalCard["bundle"],
  };
}
const fix = (c: SignalCard) => ({ ...c, cid: c.bundle.community_id });

const wrap = (pubkey: string, created_at: number): NostrEvent =>
  ({ id: (++counter).toString(16).padStart(64, "0"), kind: 1059, pubkey, created_at, tags: [], content: "", sig: "00" });

type Call = { relays: string[]; filters: Filter[]; opts: unknown };

/** A relay that answers each filter newest first, honouring until/limit. */
function fakePool(events: NostrEvent[] = [], fail = false) {
  const calls: Call[] = [];
  return {
    calls,
    request: (relays: string[], filters: Filter[], opts: { timeout: number; eventStore: null }) =>
      new Observable<NostrEvent>((sub) => {
        calls.push({ relays, filters, opts });
        if (fail) return sub.error(new Error("down"));
        for (const f of filters) {
          const matched = events.filter((e) => matchFilter(f, e)).sort((a, b) => b.created_at - a.created_at);
          for (const e of matched.slice(0, f.limit ?? Infinity)) sub.next(e);
        }
        sub.complete();
      }),
  };
}

let subs: Subscription[] = [];
function watch(observable: Observable<Activity>) {
  const seen: Activity[] = [];
  const state = { seen, done: false };
  subs.push(observable.subscribe({ next: (v) => seen.push(v), complete: () => { state.done = true; } }));
  return state;
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  for (const s of subs) s.unsubscribe();
  subs = [];
  vi.useRealTimers();
});

describe("activityRelays", () => {
  it("caps the bundle's relays like card hints and falls back to stock relays", () => {
    expect(activityRelays(["wss://1.test", "wss://2.test", "wss://3.test", "wss://4.test"])).toHaveLength(3);
    expect(activityRelays([])).toEqual(STOCK_RELAYS);
    expect(activityRelays(undefined)).toEqual(STOCK_RELAYS);
    expect(activityRelays(["ws://127.0.0.1"])).toEqual(STOCK_RELAYS);
  });
});

describe("createDiscoverSignals", () => {
  it("batches probes for one window, per relay, 10 filters per REQ", async () => {
    const pool = fakePool();
    const signals = createDiscoverSignals({ pool, now: () => NOW });
    for (let i = 0; i < 12; i++) watch(signals.activity$(fix(card([RELAY_A]))));
    watch(signals.activity$(fix(card([RELAY_A, RELAY_B]))));
    await vi.advanceTimersByTimeAsync(ACTIVITY_BATCH_MS - 1);
    expect(pool.calls).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(pool.calls.map((c) => [c.relays.join(), c.filters.length]).sort()).toEqual([
      [RELAY_A, 10], [RELAY_A, 3], [RELAY_B, 1],
    ]);
    for (const { filters } of pool.calls)
      for (const f of filters) expect(f).toMatchObject({ kinds: [1059], until: NOW, limit: 1 });
  });

  it("takes the newest wrap across a community's relays", async () => {
    const one = fix(card([RELAY_A, RELAY_B]));
    const [guestbook, control] = streamAuthors(one.bundle);
    const byRelay: Record<string, NostrEvent[]> = { [RELAY_A]: [wrap(guestbook, NOW - 900)], [RELAY_B]: [wrap(control, NOW - 30)] };
    const pools = Object.fromEntries(Object.entries(byRelay).map(([relay, events]) => [relay, fakePool(events)]));
    const calls: string[] = [];
    const pool = {
      request: (relays: string[], filters: Filter[], opts: { timeout: number; eventStore: null }) => {
        calls.push(relays.join());
        return pools[relays[0]].request(relays, filters, opts);
      },
    };
    const signals = createDiscoverSignals({ pool, now: () => NOW });
    const state = watch(signals.activity$(one));
    await vi.advanceTimersByTimeAsync(ACTIVITY_BATCH_MS);
    expect(calls.sort()).toEqual([RELAY_A, RELAY_B]);
    expect(state.seen).toEqual([NOW - 30]);
  });

  it("reports null when one relay fails and another answers with nothing", async () => {
    const one = fix(card([RELAY_A, RELAY_B]));
    const ok = fakePool();
    const down = fakePool([], true);
    const pool = {
      request: (relays: string[], filters: Filter[], opts: { timeout: number; eventStore: null }) =>
        (relays[0] === RELAY_A ? down : ok).request(relays, filters, opts),
    };
    const signals = createDiscoverSignals({ pool, now: () => NOW });
    const state = watch(signals.activity$(one));
    await vi.advanceTimersByTimeAsync(ACTIVITY_BATCH_MS);
    expect(state.seen).toEqual([null]);
  });

  it("reports the newest wrap across the stream addresses, null when none", async () => {
    const busy = fix(card());
    const empty = fix(card());
    const [guestbook, control] = streamAuthors(busy.bundle);
    // The relay honours `until`, so the forged future wrap does not hide the real newest one.
    const pool = fakePool([wrap(guestbook, NOW - 500), wrap(control, NOW - 100), wrap(guestbook, NOW + 10_000)]);
    const signals = createDiscoverSignals({ pool, now: () => NOW });
    const a = watch(signals.activity$(busy));
    const c = watch(signals.activity$(empty));
    await vi.advanceTimersByTimeAsync(ACTIVITY_BATCH_MS);
    expect(a.seen).toEqual([NOW - 100]);
    expect(c.seen).toEqual([null]);
    expect(a.done && c.done).toBe(true);
  });

  it("ignores future-dated wraps from a relay that ignores until", async () => {
    const forged = fix(card());
    const pool = fakePool([wrap(streamAuthors(forged.bundle)[0], NOW + 60)]);
    const inner = pool.request;
    pool.request = (relays, filters, opts) => inner(relays, filters.map(({ until: _until, ...f }) => f), opts);
    const signals = createDiscoverSignals({ pool, now: () => NOW });
    const b = watch(signals.activity$(forged));
    await vi.advanceTimersByTimeAsync(ACTIVITY_BATCH_MS);
    expect(pool.calls[0].filters[0].until).toBeUndefined();
    expect(b.seen).toEqual([null]);
  });

  it("caches by cid:epoch for the TTL, then probes again", async () => {
    let clock = 0;
    const one = fix(card());
    const pool = fakePool([wrap(streamAuthors(one.bundle)[0], NOW - 50)]);
    const signals = createDiscoverSignals({ pool, now: () => NOW, clock: () => clock });
    watch(signals.activity$(one));
    await vi.advanceTimersByTimeAsync(ACTIVITY_BATCH_MS);
    expect(pool.calls).toHaveLength(1);

    clock = ACTIVITY_TTL_MS - 1;
    const again = watch(signals.activity$(one));
    expect(again.seen).toEqual([NOW - 50]);
    await vi.advanceTimersByTimeAsync(ACTIVITY_BATCH_MS);
    expect(pool.calls).toHaveLength(1);

    // A new epoch is a new key.
    watch(signals.activity$({ ...one, bundle: { ...one.bundle, root_epoch: 2 } }));
    await vi.advanceTimersByTimeAsync(ACTIVITY_BATCH_MS);
    expect(pool.calls).toHaveLength(2);

    clock = ACTIVITY_TTL_MS;
    watch(signals.activity$(one));
    await vi.advanceTimersByTimeAsync(ACTIVITY_BATCH_MS);
    expect(pool.calls).toHaveLength(3);
  });

  it("shares one probe between subscribers and drops probes abandoned before sending", async () => {
    const pool = fakePool();
    const signals = createDiscoverSignals({ pool, now: () => NOW });
    const shared = fix(card());
    watch(signals.activity$(shared));
    watch(signals.activity$(shared));
    signals.activity$(fix(card())).subscribe().unsubscribe();
    await vi.advanceTimersByTimeAsync(ACTIVITY_BATCH_MS);
    expect(pool.calls).toHaveLength(1);
    expect(pool.calls[0].filters).toHaveLength(1);
  });

  it("leaves a failed probe unknown and uncached, and retries only after a doubling backoff", async () => {
    const pool = fakePool([], true);
    const signals = createDiscoverSignals({ pool, now: () => NOW });
    const one = fix(card());
    const state = watch(signals.activity$(one));
    await vi.advanceTimersByTimeAsync(ACTIVITY_BATCH_MS);
    expect(state.seen).toEqual([]);
    expect(state.done).toBe(true);
    expect(pool.calls).toHaveLength(1);

    // Re-subscribing at once waits out the backoff instead of asking again.
    const retry = watch(signals.activity$(one));
    await vi.advanceTimersByTimeAsync(ACTIVITY_RETRY_MS - 1);
    expect(pool.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1 + ACTIVITY_BATCH_MS);
    expect(pool.calls).toHaveLength(2);
    expect(retry.done).toBe(true);

    // The second failure doubles the wait.
    watch(signals.activity$(one));
    await vi.advanceTimersByTimeAsync(2 * ACTIVITY_RETRY_MS - 1);
    expect(pool.calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1 + ACTIVITY_BATCH_MS);
    expect(pool.calls).toHaveLength(3);
  });

  it("asks nothing when a subscriber waiting out the backoff leaves", async () => {
    const pool = fakePool([], true);
    const signals = createDiscoverSignals({ pool, now: () => NOW });
    const one = fix(card());
    watch(signals.activity$(one));
    await vi.advanceTimersByTimeAsync(ACTIVITY_BATCH_MS);
    signals.activity$(one).subscribe().unsubscribe();
    await vi.advanceTimersByTimeAsync(10 * ACTIVITY_RETRY_MS);
    expect(pool.calls).toHaveLength(1);
  });

  it("clears the backoff once a probe answers", async () => {
    let fail = true;
    const one = fix(card());
    const inner = fakePool([wrap(streamAuthors(one.bundle)[0], NOW - 5)]);
    const down = fakePool([], true);
    let calls = 0;
    const pool = {
      request: (relays: string[], filters: Filter[], opts: { timeout: number; eventStore: null }) => {
        calls++;
        return (fail ? down : inner).request(relays, filters, opts);
      },
    };
    let clock = 0;
    const signals = createDiscoverSignals({ pool, now: () => NOW, clock: () => clock, ttlMs: 1 });
    watch(signals.activity$(one));
    await vi.advanceTimersByTimeAsync(ACTIVITY_BATCH_MS);
    fail = false;
    clock = ACTIVITY_RETRY_MS;
    const ok = watch(signals.activity$(one));
    await vi.advanceTimersByTimeAsync(ACTIVITY_BATCH_MS);
    expect(ok.seen).toEqual([NOW - 5]);
    // Expired by the 1 ms TTL, and no backoff left: probes at once.
    clock += 10;
    watch(signals.activity$(one));
    await vi.advanceTimersByTimeAsync(ACTIVITY_BATCH_MS);
    expect(calls).toBe(3);
  });
});

describe("public channel ids from the peek", () => {
  it("probe the public channels as well as the bundle's addresses, guestbook included, under their own key", async () => {
    const one = fix(card());
    const publicId = hex();
    const [guestbook] = streamAuthors(one.bundle);
    const channelAuthor = streamAuthors(one.bundle, [publicId]).at(-1)!;
    const pool = fakePool([wrap(guestbook, NOW - 7_200), wrap(channelAuthor, NOW - 60)]);
    const signals = createDiscoverSignals({ pool, now: () => NOW });

    const base = watch(signals.activity$(one));
    await vi.advanceTimersByTimeAsync(ACTIVITY_BATCH_MS);
    expect(base.seen).toEqual([NOW - 7_200]);

    const refined = watch(signals.activity$(one, [publicId]));
    await vi.advanceTimersByTimeAsync(ACTIVITY_BATCH_MS);
    expect(pool.calls).toHaveLength(2);
    const authors = pool.calls[1].filters.flatMap((f) => f.authors ?? []);
    expect(authors).toEqual(expect.arrayContaining([guestbook, channelAuthor]));
    expect(refined.seen).toEqual([NOW - 60]);
  });

  it("still counts guestbook (join) activity once the peek has answered", async () => {
    const one = fix(card());
    const [guestbook] = streamAuthors(one.bundle);
    const pool = fakePool([wrap(guestbook, NOW - 60)]);
    const signals = createDiscoverSignals({ pool, now: () => NOW });
    const refined = watch(signals.activity$(one, []));
    await vi.advanceTimersByTimeAsync(ACTIVITY_BATCH_MS);
    expect(refined.seen).toEqual([NOW - 60]);
  });
});

describe("a throw while probing", () => {
  it("settles every probe of the round as unknown instead of leaving it stuck", async () => {
    const one = fix(card());
    const two = fix(card([RELAY_B]));
    // A malformed event makes the batch handler throw after the probes are marked sent.
    const pool = {
      request: () => new Observable<NostrEvent>((sub) => { sub.next(null as unknown as NostrEvent); sub.complete(); }),
    };
    const signals = createDiscoverSignals({ pool, now: () => NOW });
    const a = watch(signals.activity$(one));
    const b = watch(signals.activity$(two));
    await vi.advanceTimersByTimeAsync(ACTIVITY_BATCH_MS);
    expect(a).toEqual({ seen: [], done: true });
    expect(b).toEqual({ seen: [], done: true });
  });
});

describe("EventStore isolation", () => {
  it("requests with eventStore: null and never touches the shared store", async () => {
    const one = fix(card());
    const fake = fakePool([wrap(streamAuthors(one.bundle)[0], NOW - 5)]);
    sharedPool.request.mockImplementation(fake.request);
    const state = watch(sharedActivity$(one));
    await vi.advanceTimersByTimeAsync(ACTIVITY_BATCH_MS);
    expect(state.seen).toHaveLength(1);
    expect(fake.calls[0].opts).toMatchObject({ eventStore: null });
    expect(store.add).not.toHaveBeenCalled();
    expect(store.insert).not.toHaveBeenCalled();
    expect(store.update).not.toHaveBeenCalled();
  });
});
