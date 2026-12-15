import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Subject, firstValueFrom, filter, type Observable } from "rxjs";
import type { NostrEvent } from "applesauce-core/helpers/event";
import { STOCK_RELAYS } from "@applesauce/concord/helpers";

type Request = { relays: string[]; filters: { authors: string[] }[]; events: Subject<NostrEvent> };
const requests: Request[] = [];
let failRequests = false;

vi.mock("../nostr", () => ({
  pool: {
    request: (relays: string[], filters: { authors: string[] }[]) => {
      if (failRequests) throw new Error("pool failure");
      const events = new Subject<NostrEvent>();
      requests.push({ relays, filters, events });
      return events.asObservable();
    },
  },
}));

// Links are "<signer>|<relay,relay>#<token>"; bundles are JSON in the event content.
vi.mock("@applesauce/concord/helpers", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@applesauce/concord/helpers")>();
  return {
    ...actual,
    parseInviteLink: (link: string) => {
      const match = /^(\w+)\|([^#]*)#(\w+)$/.exec(link);
      if (!match) throw new Error("bad link");
      return { linkSigner: match[1], bootstrapRelays: match[2] ? match[2].split(",") : [], token: new TextEncoder().encode(match[3]) };
    },
    isValidInviteBundle: (e: NostrEvent) => e.kind === 33301,
    isInviteBundleRevoked: (e: NostrEvent) => e.content === "revoked",
    getInviteBundle: (e: NostrEvent, token: Uint8Array) => {
      const bundle = JSON.parse(e.content);
      if (bundle.token !== new TextDecoder().decode(token)) throw new Error("decrypt failed");
      return bundle;
    },
    validateInviteBundle: (bundle: { community_id?: string }) => (bundle?.community_id ? bundle : undefined),
    isInviteBundleExpired: (bundle: { expires_at?: number }, now: number) => !!bundle.expires_at && bundle.expires_at < now,
  };
});

const { resolveBundle, resetInviteBundles, CARD_HINT_LIMIT, BATCH_MS, CACHE_LIMIT, CACHE_TTL_MS, FETCH_TIMEOUT_MS } = await import("./invite-bundles");

let created = 1;
function bundleEvent(pubkey: string, content: unknown, kind = 33301): NostrEvent {
  return {
    id: `id${created}`, pubkey, created_at: created++, kind, tags: [], sig: "",
    content: typeof content === "string" ? content : JSON.stringify(content),
  };
}

const settled = <T extends { status: string }>(state$: Observable<T>) =>
  firstValueFrom(state$.pipe(filter((s) => s.status !== "loading")));

beforeEach(() => {
  vi.useFakeTimers();
  requests.length = 0;
  failRequests = false;
  resetInviteBundles();
});
afterEach(() => vi.useRealTimers());

async function flushBatch() {
  await vi.advanceTimersByTimeAsync(BATCH_MS);
}

describe("resolveBundle", () => {
  it("batches requests and groups them by filtered relay set", async () => {
    const a = settled(resolveBundle("aa|wss://r1.example.com,wss://r2.example.com#t"));
    const b = settled(resolveBundle("bb|wss://r2.example.com,wss://r1.example.com#t"));
    const c = settled(resolveBundle("cc|ws://localhost:7777#t"));
    await flushBatch();

    expect(requests).toHaveLength(2);
    expect(requests[0].relays).toEqual(["wss://r1.example.com", "wss://r2.example.com"]);
    expect(requests[0].filters).toEqual([{ kinds: [33301], authors: ["aa", "bb"] }]);
    expect(requests[1].relays).toEqual(STOCK_RELAYS);
    expect(requests[1].filters[0].authors).toEqual(["cc"]);

    requests[0].events.next(bundleEvent("aa", { token: "t", community_id: "A" }));
    requests[0].events.next(bundleEvent("bb", { token: "t", community_id: "B" }));
    requests[0].events.complete();
    requests[1].events.complete();

    expect(await a).toMatchObject({ status: "ready", bundle: { community_id: "A" }, expired: false });
    expect(await b).toMatchObject({ status: "ready", bundle: { community_id: "B" } });
    expect(await c).toEqual({ status: "missing" });
  });

  it("caps a card's relay hints and always adds the stock relays", async () => {
    const hints = [1, 2, 3, 4, 5].map((n) => `wss://r${n}.example.com`);
    const capped = settled(resolveBundle(`aa|${hints.join(",")}#t`, { hintLimit: CARD_HINT_LIMIT }));
    const full = settled(resolveBundle(`bb|${hints.join(",")}#t`));
    const none = settled(resolveBundle("cc|ws://localhost:7777#t", { hintLimit: CARD_HINT_LIMIT }));
    await flushBatch();

    expect(CARD_HINT_LIMIT).toBe(3);
    const relaysOf = (signer: string) => requests.find((r) => r.filters[0].authors.includes(signer))!.relays;
    expect(relaysOf("aa")).toEqual([...hints.slice(0, 3), ...STOCK_RELAYS]);
    // Without a limit (the Join modal) every filtered hint is still used.
    expect(relaysOf("bb")).toEqual(hints);
    expect(relaysOf("cc")).toEqual(STOCK_RELAYS);
    for (const request of requests) request.events.complete();
    await Promise.all([capped, full, none]);
  });

  it("emits loading first", async () => {
    const states: string[] = [];
    resolveBundle("aa|#t").subscribe((s) => states.push(s.status));
    expect(states).toEqual(["loading"]);
  });

  it("uses the newest valid bundle and reports tombstones as revoked", async () => {
    const state = settled(resolveBundle("aa|#t"));
    await flushBatch();
    const old = bundleEvent("aa", { token: "t", community_id: "A" });
    const tombstone = bundleEvent("aa", "revoked");
    const junk = bundleEvent("aa", "x", 1);
    requests[0].events.next(tombstone);
    requests[0].events.next(old);
    requests[0].events.next(junk);
    requests[0].events.complete();
    expect(await state).toEqual({ status: "revoked" });
  });

  it("reports failed decryption and verification as invalid", async () => {
    const wrongToken = settled(resolveBundle("aa|#wrong"));
    const unverified = settled(resolveBundle("bb|#t"));
    await flushBatch();
    requests[0].events.next(bundleEvent("aa", { token: "t", community_id: "A" }));
    requests[0].events.next(bundleEvent("bb", { token: "t" }));
    requests[0].events.complete();
    expect(await wrongToken).toEqual({ status: "invalid", error: "decrypt failed" });
    expect(await unverified).toEqual({ status: "invalid" });
  });

  it("flags expired bundles but still resolves them", async () => {
    const state = settled(resolveBundle("aa|#t"));
    await flushBatch();
    requests[0].events.next(bundleEvent("aa", { token: "t", community_id: "A", expires_at: 1 }));
    requests[0].events.complete();
    expect(await state).toMatchObject({ status: "ready", expired: true });
  });

  it("rejects links that do not parse without a request", async () => {
    expect(await settled(resolveBundle("not a link"))).toEqual({ status: "invalid" });
    await flushBatch();
    expect(requests).toHaveLength(0);
  });

  it("caches found bundles within the TTL and retries misses", async () => {
    const first = settled(resolveBundle("aa|#t"));
    const miss = settled(resolveBundle("bb|#t"));
    await flushBatch();
    requests[0].events.next(bundleEvent("aa", { token: "t", community_id: "A" }));
    requests[0].events.complete();
    await first;
    expect(await miss).toEqual({ status: "missing" });

    const again = settled(resolveBundle(" aa|#t "));
    const retry = settled(resolveBundle("bb|#t"));
    await flushBatch();
    expect(await again).toMatchObject({ status: "ready", bundle: { community_id: "A" } });
    expect(requests).toHaveLength(2);
    expect(requests[1].filters[0].authors).toEqual(["bb"]);
    requests[1].events.complete();
    expect(await retry).toEqual({ status: "missing" });
  });

  it("keeps events that arrived before a stalled relay times out", async () => {
    const state = settled(resolveBundle("aa|#t"));
    await flushBatch();
    requests[0].events.next(bundleEvent("aa", { token: "t", community_id: "A" }));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await state).toMatchObject({ status: "ready" });
  });

  it("sees a revocation once the cached bundle's TTL has passed", async () => {
    const first = settled(resolveBundle("aa|#t"));
    await flushBatch();
    requests[0].events.next(bundleEvent("aa", { token: "t", community_id: "A" }));
    requests[0].events.complete();
    expect(await first).toMatchObject({ status: "ready" });

    // Within the TTL the cached bundle answers without a request.
    expect(await settled(resolveBundle("aa|#t"))).toMatchObject({ status: "ready" });
    expect(requests).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(CACHE_TTL_MS);
    const later = settled(resolveBundle("aa|#t"));
    await flushBatch();
    expect(requests).toHaveLength(2);
    requests[1].events.next(bundleEvent("aa", "revoked"));
    requests[1].events.complete();
    expect(await later).toEqual({ status: "revoked" });
  });

  it("refetches a cached bundle when fresh is requested", async () => {
    const first = settled(resolveBundle("aa|#t"));
    await flushBatch();
    requests[0].events.next(bundleEvent("aa", { token: "t", community_id: "A" }));
    requests[0].events.complete();
    expect(await first).toMatchObject({ status: "ready" });

    const forced = settled(resolveBundle("aa|#t", { fresh: true }));
    await flushBatch();
    expect(requests).toHaveLength(2);
    requests[1].events.next(bundleEvent("aa", "revoked"));
    requests[1].events.complete();
    expect(await forced).toEqual({ status: "revoked" });
  });

  it("fetches the same signer separately per relay set", async () => {
    const a = settled(resolveBundle("aa|wss://r1.example.com#t"));
    const b = settled(resolveBundle("aa|wss://r2.example.com#t"));
    await flushBatch();
    expect(requests.map((r) => r.relays)).toEqual([["wss://r1.example.com"], ["wss://r2.example.com"]]);
    requests[0].events.complete();
    requests[1].events.next(bundleEvent("aa", { token: "t", community_id: "A" }));
    requests[1].events.complete();
    expect(await a).toEqual({ status: "missing" });
    expect(await b).toMatchObject({ status: "ready", bundle: { community_id: "A" } });
  });

  it("settles as missing when the pool throws", async () => {
    failRequests = true;
    const a = settled(resolveBundle("aa|#t"));
    const b = settled(resolveBundle("bb|#t"));
    await flushBatch();
    expect(await a).toEqual({ status: "missing" });
    expect(await b).toEqual({ status: "missing" });
  });

  it("settles as missing when a relay sends nothing and never completes", async () => {
    let state: { status: string } | undefined;
    void settled(resolveBundle("aa|#t")).then((s) => (state = s));
    await flushBatch();
    await vi.advanceTimersByTimeAsync(FETCH_TIMEOUT_MS - 1);
    expect(state).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(state).toEqual({ status: "missing" });
  });

  it("evicts the oldest cached bundles past the limit", async () => {
    const signers = Array.from({ length: CACHE_LIMIT + 1 }, (_, i) => `s${i}`);
    const states = signers.map((s) => settled(resolveBundle(`${s}|#t`)));
    await flushBatch();
    for (const s of signers) requests[0].events.next(bundleEvent(s, { token: "t", community_id: s }));
    requests[0].events.complete();
    await Promise.all(states);

    void settled(resolveBundle("s1|#t"));
    void settled(resolveBundle("s0|#t"));
    await flushBatch();
    expect(requests).toHaveLength(2);
    expect(requests[1].filters[0].authors).toEqual(["s0"]);
  });
});
