import { describe, expect, it, vi } from "vitest";
import { debounceTime, filter, firstValueFrom, Observable } from "rxjs";
import { EventStore } from "applesauce-core";
import { matchFilter, type EventTemplate, type Filter, type NostrEvent } from "applesauce-core/helpers";
import { buildInviteLink, newInviteToken, STOCK_RELAYS } from "@applesauce/concord/helpers";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools";
import type { ISigner } from "applesauce-signers";
import { foldListings } from "../helpers/discover";

vi.mock("../nostr", () => ({ pool: {}, eventStore: {} }));

const { createDiscoverListingsService, myDeletionFilters, myListingFilters } = await import("./discover-listings");
const { discoverRelays$ } = await import("../helpers/discover-relays");
const relaySet = (...lists: string[][]) => [...new Set(lists.flat().map((r) => new URL(r).href))].sort();

const sk = generateSecretKey();
const ME = getPublicKey(sk);
const signer = { getPublicKey: async () => ME, signEvent: async (t: EventTemplate) => finalizeEvent(t, sk) } as unknown as ISigner;
const link = () => {
  const signerPubkey = getPublicKey(generateSecretKey());
  return buildInviteLink("https://example.test", signerPubkey, newInviteToken(), ["wss://relay.test"]);
};
const now = () => Math.floor(Date.now() / 1000);
const sign = (t: EventTemplate) => finalizeEvent(t, sk);

/** `accept`: every relay accepts, none does, or a set of relays refuses. */
function setup(relayEvents: NostrEvent[] = [], accept: boolean | { reject: string[] } = true) {
  const store = new EventStore();
  const requests: { relays: string[]; filters: Filter[] }[] = [];
  const published: { relays: string[]; event: NostrEvent }[] = [];
  const pool = {
    request: (relays: string[], filters: Filter[]) => new Observable<NostrEvent>((sub) => {
      requests.push({ relays, filters });
      for (const event of relayEvents) if (filters.some((f) => matchFilter(f, event))) sub.next(event);
      sub.complete();
    }),
    publish: async (relays: string[], event: NostrEvent) => {
      published.push({ relays, event });
      if (typeof accept === "boolean") return [{ from: relays[0], ok: accept, message: accept ? "" : "blocked" }];
      return relays.map((from) => ({ from, ok: !accept.reject.includes(from), message: "" }));
    },
  };
  const service = createDiscoverListingsService({ pool, eventStore: store, relayListTimeoutMs: 20 });
  return { store, requests, published, service };
}

const settled = (service: ReturnType<typeof setup>["service"]) =>
  firstValueFrom(service.myListings$(ME).pipe(filter((s) => !s.loading)));

describe("myListings$", () => {
  it("reads your listings and honours your deletions, including k-less ones", async () => {
    const [a, b, c] = [link(), link(), link()];
    const keptOld = sign({ kind: 3314, content: a, tags: [], created_at: now() - 300 });
    const keptNew = sign({ kind: 3314, content: a, tags: [], created_at: now() - 200 });
    const gone = sign({ kind: 3314, content: b, tags: [], created_at: now() - 200 });
    const goneLegacy = sign({ kind: 3314, content: c, tags: [], created_at: now() - 200 });
    const deletion = sign({ kind: 5, content: "", tags: [["e", gone.id], ["k", "3314"]], created_at: now() - 100 });
    const legacyDeletion = sign({ kind: 5, content: "", tags: [["e", goneLegacy.id]], created_at: now() - 100 });
    const { service, requests } = setup([keptOld, keptNew, gone, goneLegacy, deletion, legacyDeletion]);

    const state = await settled(service);
    expect(state.listings.map((l) => l.event.id)).toEqual([keptNew.id]);
    expect(state.listings[0].copies).toEqual([keptOld.id]);
    expect(requests[0].filters).toEqual(myListingFilters(ME));
    expect(requests[0].relays).toEqual(relaySet(STOCK_RELAYS));
    expect(requests[1].filters[0]["#e"]?.sort()).toEqual([keptOld.id, keptNew.id, gone.id, goneLegacy.id].sort());
  });

  it("sends no deletion lookup when you have no listings", async () => {
    const { service, requests } = setup();
    expect((await settled(service)).listings).toEqual([]);
    expect(requests).toHaveLength(1);
  });

  it("reads and publishes on your own NIP-65 relays too", async () => {
    const { service, store, published } = setup();
    store.add(sign({ kind: 10002, content: "", tags: [["r", "wss://mine.test", "write"]], created_at: now() - 50 }));
    expect(await service.relaysFor(ME)).toEqual(relaySet(STOCK_RELAYS, ["wss://mine.test"]));
    await service.publishListing(signer, ME, link());
    expect(published[0].relays).toEqual(relaySet(STOCK_RELAYS, ["wss://mine.test"]));
  });

  it("reads again on your relays once your relay list arrives", async () => {
    const { service, store, requests } = setup();
    const sub = service.myListings$(ME).subscribe();
    await settled(service);
    expect(requests.at(-1)!.relays).toEqual(relaySet(STOCK_RELAYS));
    store.add(sign({ kind: 10002, content: "", tags: [["r", "wss://late.test"]], created_at: now() - 50 }));
    await new Promise((r) => setTimeout(r, 10));
    await settled(service);
    expect(requests.at(-1)!.relays).toEqual(relaySet(STOCK_RELAYS, ["wss://late.test"]));
    sub.unsubscribe();
  });

  it("publishes to the very set Discover reads from", async () => {
    const { service, store, requests, published } = setup();
    store.add(sign({ kind: 10002, content: "", tags: [["r", "wss://out.test", "write"], ["r", "wss://in.test", "read"]], created_at: now() - 50 }));
    await settled(service);
    await service.publishListing(signer, ME, link());
    // The settled value: the stream emits once per mailbox as they arrive synchronously.
    const discoverReads = await firstValueFrom(discoverRelays$(ME, store).pipe(debounceTime(0)));
    expect(discoverReads).toEqual(relaySet(STOCK_RELAYS, ["wss://out.test", "wss://in.test"]));
    expect(requests[0].relays).toEqual(discoverReads);
    expect(published[0].relays).toEqual(discoverReads);
  });
});

describe("publishing", () => {
  it("publishes a listing and shows it, then unlists every copy", async () => {
    const { service, published } = setup();
    const l = link();
    const event = await service.publishListing(signer, ME, l);
    expect(event).toMatchObject({ kind: 3314, content: l, tags: [], pubkey: ME });
    expect((await settled(service)).listings.map((x) => x.event.id)).toEqual([event.id]);

    const { event: deletion, rejected } = await service.unlist(signer, ME, [event.id]);
    expect(deletion.tags).toEqual([["e", event.id], ["k", "3314"]]);
    expect(rejected).toEqual([]);
    expect(published.map((p) => p.event.kind)).toEqual([3314, 5]);
    expect((await settled(service)).listings).toEqual([]);
  });

  it("keeps nothing locally when no relay accepts", async () => {
    const { service, store } = setup([], false);
    await expect(service.publishListing(signer, ME, link())).rejects.toThrow(/No relay accepted/);
    expect(store.getByFilters({ kinds: [3314] })).toHaveLength(0);
  });

  it("reports the relays that refused a deletion, and retries only those", async () => {
    const refusing = relaySet(STOCK_RELAYS)[0];
    const { service, published } = setup([], { reject: [refusing] });
    const event = await service.publishListing(signer, ME, link());
    const result = await service.unlist(signer, ME, [event.id]);
    expect(result.rejected).toEqual([refusing]);
    const retried = await service.retryUnlist(signer, ME, result);
    expect(published.at(-1)).toEqual({ relays: [refusing], event: result.event });
    expect(retried.rejected).toEqual([refusing]);
  });

  it("refuses non-links and empty unlists", async () => {
    const { service, published } = setup();
    await expect(service.publishListing(signer, ME, "hello")).rejects.toThrow();
    await expect(service.unlist(signer, ME, [])).rejects.toThrow();
    expect(published).toHaveLength(0);
    expect(myDeletionFilters(ME, [])).toEqual([]);
  });
});

describe("unlistLinks", () => {
  it("unlists every copy of revoked Discover links, and nothing else", async () => {
    const discover = link();
    const other = link();
    const signerOf = (l: string) => {
      const listing = foldListings([sign({ kind: 3314, content: l, tags: [], created_at: now() - 10 })])[0];
      return listing.linkSigner;
    };
    const old = sign({ kind: 3314, content: discover, tags: [], created_at: now() - 300 });
    const fresh = sign({ kind: 3314, content: discover, tags: [], created_at: now() - 200 });
    const kept = sign({ kind: 3314, content: other, tags: [], created_at: now() - 200 });
    const { service, published } = setup([old, fresh, kept]);

    const none = await service.unlistLinks(signer, ME, [{ label: "Friends", signerPubkey: signerOf(other) }]);
    expect(none).toBeUndefined();
    const result = await service.unlistLinks(signer, ME, [
      { label: "Discover", signerPubkey: signerOf(discover) },
      { label: "Friends", signerPubkey: signerOf(other) },
    ]);
    expect(result!.event.tags).toEqual([["e", fresh.id], ["e", old.id], ["k", "3314"]]);
    expect(published).toHaveLength(1);
    expect((await settled(service)).listings.map((l) => l.event.id)).toEqual([kept.id]);
  });
});
