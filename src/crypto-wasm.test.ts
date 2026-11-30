// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventStore } from "applesauce-core";
import { finalizeEvent, generateSecretKey, verifyEvent } from "nostr-tools/pure";
import { initNostrWasm } from "nostr-wasm";

vi.mock("nostr-wasm", () => ({ initNostrWasm: vi.fn() }));

const realWasm = (await vi.importActual<typeof import("nostr-wasm")>("nostr-wasm")).initNostrWasm();
const template = () => ({ kind: 1, content: "backend test", created_at: 1700000000, tags: [] });

async function setup() {
  const preferences = await import("./services/crypto");
  const policy = await import("./services/signature-verification");
  const concord = await import("@applesauce/concord/helpers");
  const { initializeCrypto } = await import("./crypto-wasm");
  const store = new EventStore();
  initializeCrypto(store);
  return { ...preferences, ...policy, ...concord, store };
}

beforeEach(() => {
  vi.resetModules();
  localStorage.clear();
  vi.mocked(initNostrWasm).mockReset().mockImplementation(() => realWasm);
});

afterEach(() => vi.restoreAllMocks());

describe("crypto backend selection", () => {
  it("defaults to WASM and installs supported signing and derivation operations", async () => {
    const app = await setup();
    expect(app.cryptoImplementation$.value).toBe("wasm");
    await vi.waitFor(() => expect(app.cryptoStatus$.value).toBe("wasm"));
    const backend = app.getCryptoBackend();
    const secret = backend.generateSecretKey();
    const event = backend.finalizeEvent(template(), secret);
    expect(event.pubkey).toBe(backend.getPublicKey(secret));
    expect(verifyEvent({ ...event })).toBe(true);
    expect(app.store.verifyEvent!({ ...event })).toBe(true);
    expect(backend.verifyWrappedEvent({ ...event, content: "tampered" })).toBe(false);
    expect(backend.finalizeEvent).not.toBe(app.createCryptoBackend().finalizeEvent);
    const input = { secret: new Uint8Array(32).fill(7), id: new Uint8Array(32), label: "concord/channel", epoch: 3 };
    expect(backend.deriveGroupKey(input)).toEqual(app.createCryptoBackend().deriveGroupKey(input));
    app.setCryptoImplementation("javascript");
    const javascriptEvent = app.getCryptoBackend().finalizeEvent(template(), secret);
    app.setCryptoImplementation("wasm");
    expect(app.getCryptoBackend().verifyEvent(JSON.parse(JSON.stringify(javascriptEvent)))).toBe(true);
  });

  it("honors persisted JavaScript without initializing WASM", async () => {
    localStorage.setItem("accordion:cryptoImplementation", "javascript");
    const app = await setup();
    expect(app.cryptoStatus$.value).toBe("javascript");
    expect(initNostrWasm).not.toHaveBeenCalled();
    expect(app.getCryptoBackend().finalizeEvent).toBe(app.createCryptoBackend().finalizeEvent);
    const event = JSON.parse(JSON.stringify(finalizeEvent(template(), generateSecretKey())));
    expect(app.store.verifyEvent!({ ...event, content: "tampered" })).toBe(false);
    app.setCryptoImplementation("wasm");
    await vi.waitFor(() => expect(app.cryptoStatus$.value).toBe("wasm"));
    app.setCryptoImplementation("javascript");
    expect(localStorage.getItem("accordion:cryptoImplementation")).toBe("javascript");
    expect(app.getCryptoBackend().finalizeEvent).toBe(app.createCryptoBackend().finalizeEvent);
  });

  it("does not activate WASM if the preference changes during initialization", async () => {
    let resolve!: (wasm: Awaited<typeof realWasm>) => void;
    vi.mocked(initNostrWasm).mockReturnValue(new Promise((done) => { resolve = done; }));
    const app = await setup();
    expect(app.cryptoStatus$.value).toBe("loading");
    app.setCryptoImplementation("javascript");
    resolve(await realWasm);
    await vi.waitFor(() => expect(initNostrWasm).toHaveBeenCalledTimes(1));
    // Let the initialization's chained callbacks finish before inspecting selection.
    await new Promise<void>((done) => queueMicrotask(done));
    expect(app.cryptoStatus$.value).toBe("javascript");
    expect(app.getCryptoBackend().finalizeEvent).toBe(app.createCryptoBackend().finalizeEvent);
    app.setCryptoImplementation("wasm");
    await vi.waitFor(() => expect(app.cryptoStatus$.value).toBe("wasm"));
    expect(initNostrWasm).toHaveBeenCalledTimes(1);
  });

  it("falls back on initialization failure without accepting invalid signatures", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.mocked(initNostrWasm).mockRejectedValue(new Error("WASM unavailable"));
    const app = await setup();
    await vi.waitFor(() => expect(app.cryptoStatus$.value).toBe("fallback"));
    const event = JSON.parse(JSON.stringify(finalizeEvent(template(), generateSecretKey())));
    expect(app.getCryptoBackend().verifyWrappedEvent({ ...event, sig: "0".repeat(128) })).toBe(false);
    expect(app.cryptoImplementation$.value).toBe("wasm");
  });

  it("keeps signature policy independent from backend selection", async () => {
    const app = await setup();
    app.setSignatureVerificationMode("none");
    await vi.waitFor(() => expect(app.cryptoStatus$.value).toBe("wasm"));
    const event = JSON.parse(JSON.stringify(finalizeEvent(template(), generateSecretKey())));
    const invalid = () => ({ ...event, content: "tampered" });
    expect(app.getCryptoBackend().verifyWrappedEvent(invalid())).toBe(true);
    app.setCryptoImplementation("javascript");
    expect(app.store.verifyEvent!(invalid())).toBe(true);
    app.setSignatureVerificationMode("full");
    expect(app.getCryptoBackend().verifyWrappedEvent(invalid())).toBe(false);
    app.setCryptoImplementation("wasm");
    expect(app.store.verifyEvent!(invalid())).toBe(false);
    expect(verifyEvent(app.getCryptoBackend().finalizeEvent(template(), generateSecretKey()))).toBe(true);
  });

  it("keeps the selected preference in memory when browser storage is unavailable", async () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("blocked"); });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("blocked"); });
    const app = await setup();
    expect(app.cryptoImplementation$.value).toBe("wasm");
    app.setCryptoImplementation("javascript");
    expect(app.cryptoStatus$.value).toBe("javascript");
  });
});
