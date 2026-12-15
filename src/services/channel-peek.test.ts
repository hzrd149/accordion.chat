import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NEVER, Observable, of, type Subscription } from "rxjs";
import type { Filter, NostrEvent } from "applesauce-core/helpers";
import type { InviteBundle } from "@applesauce/concord";
import { createCommunity, deriveConcordKeys, wrapForTarget } from "@applesauce/concord/helpers";
import { PrivateKeySigner } from "applesauce-signers";
import { toHex } from "../helpers/bytes";

const store = vi.hoisted(() => ({ add: vi.fn(), insert: vi.fn(), update: vi.fn() }));
const sharedPool = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("../nostr", () => ({ pool: sharedPool, eventStore: store }));
vi.mock("./concord", () => ({ concordClient$: of(null) }));
vi.mock("./community-preview", () => ({ getPreview: () => undefined }));

const { channelPeek$: sharedPeek$, createChannelPeek, foldControlWraps, PEEK_TIMEOUT_MS, PEEK_TTL_MS } = await import("./channel-peek");
type ChannelPeek = import("./channel-peek").ChannelPeek;
type PeekCard = import("./channel-peek").PeekCard;

const hex = () => toHex(crypto.getRandomValues(new Uint8Array(32)));
type RequestOpts = { timeout: number; eventStore: null };

/** A community founded with the SDK's own genesis builder, its Control wraps signed and wrapped for real. */
async function founded() {
  const signer = new PrivateKeySigner();
  const owner = await signer.getPublicKey();
  const genesis = await createCommunity({ ownerPubkey: owner, name: "Peek", relays: ["wss://a.test"] });
  const keys = deriveConcordKeys(genesis.material, []);
  const wraps: NostrEvent[] = [];
  for (const rumor of genesis.controlRumors)
    wraps.push((await wrapForTarget(keys, { plane: "control" }, signer, rumor, { plaintext: true })).wrap);
  // An invite bundle carries read material only: no control_root.
  const { control_root: _staff, ...material } = genesis.material as typeof genesis.material & { control_root?: string };
  const bundle = { ...material, channels: [], held_roots: [] } as unknown as InviteBundle;
  return { bundle, wraps, generalChannelId: genesis.generalChannelId };
}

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
  it("counts the channels of real Control wraps and lists the public ones", async () => {
    const { bundle, wraps, generalChannelId } = await founded();
    expect(foldControlWraps(bundle, wraps, Date.now())).toEqual({ count: 1, publicIds: [generalChannelId] });
  });

  it("skips wraps off the control address, badly signed, or duplicated", async () => {
    const { bundle, wraps } = await founded();
    const elsewhere = wraps.map((wrap) => ({ ...wrap, pubkey: hex() }));
    // Through JSON, so no cached verification symbol rides along.
    const forged = wraps.map((wrap) => ({ ...JSON.parse(JSON.stringify(wrap)), sig: "00".repeat(64) }) as NostrEvent);
    expect(foldControlWraps(bundle, elsewhere, Date.now()).count).toBe(0);
    expect(foldControlWraps(bundle, forged, Date.now()).count).toBe(0);
    expect(foldControlWraps(bundle, [...wraps, ...wraps], Date.now()).count).toBe(1);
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
    expect(pending[0].filters).toEqual([{ kinds: [1059], authors: [expect.any(String)] }]);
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

  it("caches by cid:epoch for the TTL", async () => {
    const { bundle, wraps } = await founded();
    let clock = Date.now();
    let calls = 0;
    const pool = { request: () => { calls++; return of(...wraps); } };
    const peek = createChannelPeek({ pool, clock: () => clock });
    const card = { cid: bundle.community_id, bundle };
    expect(watch(peek.channelPeek$(card)).seen).toEqual([{ count: 1, publicIds: [expect.any(String)] }]);
    clock += PEEK_TTL_MS - 1;
    expect(watch(peek.channelPeek$(card)).seen).toHaveLength(1);
    expect(calls).toBe(1);
    watch(peek.channelPeek$({ ...card, bundle: { ...bundle, root_epoch: bundle.root_epoch + 1 } }));
    expect(calls).toBe(2);
    clock += 1;
    watch(peek.channelPeek$(card));
    expect(calls).toBe(3);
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
    expect(state.seen).toEqual([{ count: 3, publicIds: ["a", "c"] }]);
    expect(pool.request).not.toHaveBeenCalled();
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
