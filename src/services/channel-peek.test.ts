import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NEVER, Observable, of, type Subscription } from "rxjs";
import type { Filter, NostrEvent } from "applesauce-core/helpers";
import type { InviteBundle } from "@applesauce/concord";
import { STOCK_RELAYS, controlKeyFor, createCommunity, decodeWrap, deriveConcordKeys, wrapForTarget } from "@applesauce/concord/helpers";
import { EditionFactory } from "@applesauce/concord/factories";
import { PrivateKeySigner } from "applesauce-signers";
import { toHex } from "../helpers/bytes";

const store = vi.hoisted(() => ({ add: vi.fn(), insert: vi.fn(), update: vi.fn() }));
const sharedPool = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("../nostr", () => ({ pool: sharedPool, eventStore: store }));
const engine = vi.hoisted(() => ({ client: null as unknown, preview: undefined as unknown }));
vi.mock("./concord", async () => {
  const { defer, of } = await import("rxjs");
  return { concordClient$: defer(() => of(engine.client)) };
});
vi.mock("./community-preview", () => ({ getPreview: () => engine.preview }));

const { channelPeek$: sharedPeek$, createChannelPeek, foldControlWraps, foldControlWraps$, peekKey, peekRelays, PEEK_TIMEOUT_MS, PEEK_TTL_MS, PEEK_WRAP_LIMIT } =
  await import("./channel-peek");
type ChannelPeek = import("./channel-peek").ChannelPeek;
type PeekCard = import("./channel-peek").PeekCard;

const hex = () => toHex(crypto.getRandomValues(new Uint8Array(32)));
type RequestOpts = { timeout: number; eventStore: null };

/**
 * A community founded with the SDK's own genesis builder, its Control wraps
 * signed and wrapped for real. `preSplit` strips the split fields, so the
 * control address is derived from the root, as before the split.
 */
async function founded({ preSplit = false } = {}) {
  const signer = new PrivateKeySigner();
  const owner = await signer.getPublicKey();
  const genesis = await createCommunity({ ownerPubkey: owner, name: "Peek", relays: ["wss://a.test"] });
  type Material = typeof genesis.material & { control_root?: string; control_pk?: string };
  const { control_root: _root, control_pk: _pk, ...legacy } = genesis.material as Material;
  const full = (preSplit ? legacy : genesis.material) as typeof genesis.material;
  const keys = deriveConcordKeys(full, []);
  const wrapAs = async (author: PrivateKeySigner, rumor: Parameters<typeof wrapForTarget>[3]) =>
    (await wrapForTarget(keys, { plane: "control" }, author, rumor, { plaintext: true })).wrap;
  const wraps: NostrEvent[] = [];
  for (const rumor of genesis.controlRumors) wraps.push(await wrapAs(signer, rumor));
  // An invite bundle carries read material only: no control_root.
  const { control_root: _staff, ...material } = full as Material;
  const bundle = { ...material, channels: [], held_roots: [] } as unknown as InviteBundle;
  return { bundle, wraps, wrapAs };
}

/** The same wrap with a zeroed signature, through JSON so no cached verification symbol rides along. */
const badlySigned = (wrap: NostrEvent) => ({ ...JSON.parse(JSON.stringify(wrap)), sig: "00".repeat(64) }) as NostrEvent;

function fakeCard(epoch = 1): PeekCard {
  const cid = hex();
  return { cid, bundle: { community_id: cid, community_root: hex(), root_epoch: epoch, owner: hex(), owner_salt: hex(), channels: [], relays: ["wss://a.test"], name: "x", held_roots: [] } as unknown as InviteBundle };
}

let subs: Subscription[] = [];
function watch(observable: Observable<ChannelPeek>) {
  const state = { seen: [] as ChannelPeek[], done: false };
  subs.push(observable.subscribe({ next: (v) => state.seen.push(v), complete: () => { state.done = true; } }));
  return state;
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  for (const s of subs) s.unsubscribe();
  subs = [];
  vi.useRealTimers();
});

describe("foldControlWraps", () => {
  it("counts the channels of real Control wraps", async () => {
    const { bundle, wraps } = await founded();
    expect(foldControlWraps(bundle, wraps, Date.now())).toEqual({ count: 1 });
  });

  it("skips wraps off the control address, badly signed, or duplicated", async () => {
    const { bundle, wraps } = await founded();
    const elsewhere = wraps.map((wrap) => ({ ...wrap, pubkey: hex() }));
    const forged = wraps.map(badlySigned);
    expect(foldControlWraps(bundle, elsewhere, Date.now()).count).toBe(0);
    expect(foldControlWraps(bundle, forged, Date.now()).count).toBe(0);
    expect(foldControlWraps(bundle, [...wraps, ...wraps], Date.now()).count).toBe(1);
  });

  it("keeps the real wrap when a badly signed copy of it arrives first", async () => {
    const { bundle, wraps } = await founded();
    expect(foldControlWraps(bundle, [...wraps.map(badlySigned), ...wraps], Date.now()).count).toBe(1);
  });

  it("peeks a pre-split bundle (no control_pk) at its root-derived control address", async () => {
    const { bundle, wraps } = await founded({ preSplit: true });
    expect("control_pk" in bundle).toBe(false);
    expect(wraps[0].pubkey).toBe(controlKeyFor(bundle).pk);
    expect(foldControlWraps(bundle, wraps, Date.now())).toEqual({ count: 1 });
  });

  it("rejects a channel edition sealed by a member who is not staff", async () => {
    const { bundle, wraps, wrapAs } = await founded();
    const member = new PrivateKeySigner();
    const rumor = await EditionFactory.create({
      vsk: 2, eid: hex(), version: 1 as never, content: JSON.stringify({ name: "rogue", private: false }),
    });
    const rogue = await wrapAs(member, rumor as Parameters<typeof wrapAs>[1]);
    // It opens fine and is sealed by the member; the fold is what refuses it.
    expect(decodeWrap(rogue, controlKeyFor(bundle).convKey)?.author).toBe(await member.getPublicKey());
    expect(foldControlWraps(bundle, [...wraps, rogue], Date.now()).count).toBe(1);
  });

  it("yields between chunks and gives the same answer", async () => {
    const { bundle, wraps } = await founded();
    const verify = vi.fn(() => true);
    let result: unknown;
    const sub = foldControlWraps$(bundle, wraps, Date.now, verify, 1).subscribe((value) => { result = value; });
    expect(verify).toHaveBeenCalledTimes(1);
    expect(result).toBeUndefined();
    await vi.runAllTimersAsync();
    expect(verify).toHaveBeenCalledTimes(wraps.length);
    expect(result).toEqual(foldControlWraps(bundle, wraps, Date.now()));
    sub.unsubscribe();
  });
});

describe("createChannelPeek", () => {
  it("reads one card at a time, first come first served", async () => {
    const pending: { relays: string[]; filters: Filter[]; finish: () => void }[] = [];
    const pool = {
      request: (relays: string[], filters: Filter[], _opts: RequestOpts) =>
        new Observable<NostrEvent>((sub) => { pending.push({ relays, filters, finish: () => sub.complete() }); }),
    };
    const peek = createChannelPeek({ pool });
    const a = watch(peek.channelPeek$(fakeCard()));
    const b = watch(peek.channelPeek$(fakeCard()));
    expect(pending).toHaveLength(1);
    expect(pending[0].filters).toEqual([{ kinds: [1059], authors: [expect.any(String)], limit: PEEK_WRAP_LIMIT }]);
    pending[0].finish();
    expect(a.done).toBe(true);
    expect(a.seen).toEqual([]);
    expect(pending).toHaveLength(2);
    pending[1].finish();
    expect(b.done).toBe(true);
  });

  it("gives up on a peek after its timeout, cancels its request and moves on", async () => {
    let cancelled = 0;
    let calls = 0;
    const pool = {
      request: () => new Observable<NostrEvent>(() => { calls++; return () => { cancelled++; }; }),
    };
    const peek = createChannelPeek({ pool });
    const a = watch(peek.channelPeek$(fakeCard()));
    watch(peek.channelPeek$(fakeCard()));
    await vi.advanceTimersByTimeAsync(PEEK_TIMEOUT_MS - 1);
    expect(a.done).toBe(false);
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(a.done).toBe(true);
    expect(a.seen).toEqual([]);
    expect(cancelled).toBe(1);
    expect(calls).toBe(2);
  });

  it("drops a waiting peek whose subscribers leave before it starts", () => {
    let calls = 0;
    const pool = { request: () => { calls++; return NEVER as Observable<NostrEvent>; } };
    const peek = createChannelPeek({ pool });
    watch(peek.channelPeek$(fakeCard()));
    peek.channelPeek$(fakeCard()).subscribe().unsubscribe();
    expect(calls).toBe(1);
  });

  it("caches by cid:epoch:control address for the TTL", async () => {
    const { bundle, wraps } = await founded();
    let clock = Date.now();
    let calls = 0;
    const pool = { request: () => { calls++; return of(...wraps); } };
    const peek = createChannelPeek({ pool, clock: () => clock });
    const card = { cid: bundle.community_id, bundle };
    expect(watch(peek.channelPeek$(card)).seen).toEqual([{ count: 1 }]);
    clock += PEEK_TTL_MS - 1;
    expect(watch(peek.channelPeek$(card)).seen).toHaveLength(1);
    expect(calls).toBe(1);
    watch(peek.channelPeek$({ ...card, bundle: { ...bundle, root_epoch: bundle.root_epoch + 1 } }));
    expect(calls).toBe(2);
    clock += 1;
    watch(peek.channelPeek$(card));
    expect(calls).toBe(3);
  });

  it("keys the cache by the control address, so a crafted bundle cannot answer for the real one", async () => {
    const real = await founded();
    const crafted = await founded();
    const card = { cid: real.bundle.community_id, bundle: real.bundle };
    // Same cid and epoch, another community's control_pk and root.
    const fake = { cid: card.cid, bundle: { ...crafted.bundle, community_id: card.cid, root_epoch: real.bundle.root_epoch } };
    expect(peekKey(card, controlKeyFor(real.bundle).pk)).not.toBe(peekKey(fake, controlKeyFor(fake.bundle).pk));
    const authors: string[] = [];
    const pool = {
      request: (_relays: string[], filters: Filter[]) => {
        authors.push(...(filters[0].authors ?? []));
        return of(...(filters[0].authors?.[0] === real.bundle.control_pk ? real.wraps : crafted.wraps));
      },
    };
    const peek = createChannelPeek({ pool });
    watch(peek.channelPeek$(fake));
    expect(watch(peek.channelPeek$(card)).seen).toEqual([{ count: 1 }]);
    expect(authors).toEqual([crafted.bundle.control_pk, real.bundle.control_pk]);
  });

  it("gives up unread when more wraps than the cap arrive", () => {
    const flood = Array.from({ length: PEEK_WRAP_LIMIT + 1 }, (_, i) =>
      ({ id: i.toString(16).padStart(64, "0"), kind: 1059, pubkey: "", created_at: 0, tags: [], content: "", sig: "" }) as NostrEvent);
    let emitted = 0;
    let cancelled = false;
    const pool = {
      request: () => new Observable<NostrEvent>((sub) => {
        // Duplicates count once; then one past the cap ends the request.
        sub.next(flood[0]);
        for (const wrap of [...flood, ...flood]) { if (sub.closed) break; emitted++; sub.next(wrap); }
        return () => { cancelled = true; };
      }),
    };
    const verify = vi.fn(() => true);
    const peek = createChannelPeek({ pool, verify });
    const state = watch(peek.channelPeek$(fakeCard()));
    expect(state).toEqual({ seen: [], done: true });
    expect(emitted).toBe(PEEK_WRAP_LIMIT + 1);
    expect(cancelled).toBe(true);
    expect(verify).not.toHaveBeenCalled();
  });

  it("cancels a running peek whose subscribers all leave, and starts the next", () => {
    let calls = 0;
    let cancelled = 0;
    const pool = { request: () => new Observable<NostrEvent>(() => { calls++; return () => { cancelled++; }; }) };
    const peek = createChannelPeek({ pool });
    const first = peek.channelPeek$(fakeCard()).subscribe();
    watch(peek.channelPeek$(fakeCard()));
    expect(calls).toBe(1);
    first.unsubscribe();
    expect(cancelled).toBe(1);
    expect(calls).toBe(2);
  });

  it("does not cache a peek that learned nothing", () => {
    let calls = 0;
    const pool = { request: (): Observable<NostrEvent> => { calls++; return of(); } };
    const peek = createChannelPeek({ pool });
    const card = fakeCard();
    expect(watch(peek.channelPeek$(card)).seen).toEqual([]);
    watch(peek.channelPeek$(card));
    expect(calls).toBe(2);
  });

  it("reads an existing engine's channel views instead of the relays", () => {
    const pool = { request: vi.fn() };
    const views = [
      { channel_id: "a", private: false }, { channel_id: "b", private: true }, { channel_id: "c", private: false },
    ];
    const peek = createChannelPeek({ pool, engineViews: () => of([], views) as never });
    const state = watch(peek.channelPeek$(fakeCard()));
    expect(state.seen).toEqual([{ count: 3 }]);
    expect(pool.request).not.toHaveBeenCalled();
  });
});

describe("peekRelays", () => {
  it("caps the bundle's relays like card hints and falls back to stock relays", () => {
    expect(peekRelays(["wss://1.test", "wss://2.test", "wss://3.test", "wss://4.test"])).toHaveLength(3);
    expect(peekRelays([])).toEqual(STOCK_RELAYS);
    expect(peekRelays(undefined)).toEqual(STOCK_RELAYS);
    expect(peekRelays(["ws://127.0.0.1"])).toEqual(STOCK_RELAYS);
  });
});

describe("the engine shortcut", () => {
  afterEach(() => {
    engine.client = null;
    engine.preview = undefined;
    sharedPool.request.mockReset();
  });

  it("reads a preview held by the active client", () => {
    const active = { getCommunity: () => undefined };
    engine.client = active;
    engine.preview = { client: active, community: { channelViews$: of([{ channel_id: "a", private: false }]) } };
    const state = watch(sharedPeek$(fakeCard()));
    expect(state.seen).toEqual([{ count: 1 }]);
    expect(sharedPool.request).not.toHaveBeenCalled();
  });

  it("ignores a preview held by another account's client", () => {
    engine.client = { getCommunity: () => undefined };
    engine.preview = { client: { getCommunity: () => undefined }, community: { channelViews$: of([{ channel_id: "a", private: false }]) } };
    sharedPool.request.mockReturnValue(of());
    const state = watch(sharedPeek$(fakeCard()));
    expect(state.seen).toEqual([]);
    expect(sharedPool.request).toHaveBeenCalledTimes(1);
  });
});

describe("EventStore isolation", () => {
  it("requests with eventStore: null and never touches the shared store", async () => {
    const { bundle, wraps } = await founded();
    const opts: RequestOpts[] = [];
    sharedPool.request.mockImplementation((_relays: string[], _filters: Filter[], o: RequestOpts) => { opts.push(o); return of(...wraps); });
    const state = watch(sharedPeek$({ cid: bundle.community_id, bundle }));
    expect(state.seen).toHaveLength(1);
    expect(opts).toEqual([{ timeout: expect.any(Number), eventStore: null }]);
    expect(store.add).not.toHaveBeenCalled();
    expect(store.insert).not.toHaveBeenCalled();
    expect(store.update).not.toHaveBeenCalled();
  });
});
