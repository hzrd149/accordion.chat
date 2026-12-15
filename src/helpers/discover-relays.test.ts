import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { debounceTime, firstValueFrom } from "rxjs";
import { EventStore } from "applesauce-core";
import { STOCK_RELAYS } from "@applesauce/concord/helpers";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools";
import { discoverRelays$, discoverRelaysOnce, relaySet } from "./discover-relays";

const sk = generateSecretKey();
const ME = getPublicKey(sk);
const settled = (store: EventStore) => firstValueFrom(discoverRelays$(ME, store).pipe(debounceTime(0)));

describe("relaySet", () => {
  it("normalises, deduplicates and sorts, dropping non-relays", () => {
    expect(relaySet(["wss://b.test", "wss://a.test/"], ["wss://A.test", "http://[bad"])).toEqual(["wss://a.test/", "wss://b.test/"]);
  });
});

describe("Discover relays", () => {
  it("are the stock relays plus your NIP-65 relays of any marker, streamed or one-off", async () => {
    const store = new EventStore();
    store.add(finalizeEvent({
      kind: 10002, content: "", created_at: 1_800_000_000,
      tags: [["r", "wss://out.test", "write"], ["r", "wss://in.test", "read"], ["r", "wss://both.test"]],
    }, sk));
    const expected = relaySet(STOCK_RELAYS, ["wss://out.test", "wss://in.test", "wss://both.test"]);
    expect(await settled(store)).toEqual(expected);
    expect(await discoverRelaysOnce(ME, store, 20)).toEqual(expected);
  });

  it("fall back to the stock relays without a relay list", async () => {
    const store = new EventStore();
    expect(await settled(store)).toEqual(relaySet(STOCK_RELAYS));
    expect(await discoverRelaysOnce(ME, store, 20)).toEqual(relaySet(STOCK_RELAYS));
    expect(await firstValueFrom(discoverRelays$(undefined, store))).toEqual(relaySet(STOCK_RELAYS));
  });

  it("are the one source for both the Discover feed and Share to Discover", () => {
    // Parity guard: neither service may build its own relay set.
    for (const file of ["../services/discover.ts", "../services/discover-listings.ts"]) {
      const source = readFileSync(new URL(file, import.meta.url), "utf8");
      expect(source, file).toMatch(/from "\.\.\/helpers\/discover-relays"/);
      expect(source, file).not.toMatch(/function relaySet|getOutboxes|getInboxes|outboxes\$/);
    }
  });
});
