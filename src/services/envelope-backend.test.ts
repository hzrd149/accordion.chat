import { describe, expect, it, vi } from "vitest";
import { chooseEnvelopeBackend, readEnvelopeBackendOverride } from "./envelope-backend";
import { classifyEnvelopeFiles } from "./sqlite/maintenance";
import { envelopeFileName } from "./sqlite/envelopes";

describe("envelope backend selection", () => {
  it("uses SQLite when the pool starts", async () => {
    expect(await chooseEnvelopeBackend({ supported: true, probe: async () => {} })).toEqual({ backend: "sqlite" });
  });

  it("honours the IndexedDB override without starting SQLite", async () => {
    const probe = vi.fn(async () => {});
    expect(await chooseEnvelopeBackend({ override: "indexeddb", supported: true, probe }))
      .toEqual({ backend: "indexeddb", reason: "override" });
    expect(probe).not.toHaveBeenCalled();
  });

  it("falls back when OPFS is missing", async () => {
    const probe = vi.fn(async () => {});
    expect(await chooseEnvelopeBackend({ supported: false, probe })).toEqual({ backend: "indexeddb", reason: "unsupported" });
    expect(probe).not.toHaveBeenCalled();
  });

  it("falls back and releases the worker when the pool fails", async () => {
    const abandon = vi.fn();
    const choice = await chooseEnvelopeBackend({
      supported: true, abandon,
      probe: async () => { throw new Error("NoModificationAllowedError"); },
    });
    expect(choice).toMatchObject({ backend: "indexeddb", reason: "failed", error: "NoModificationAllowedError" });
    expect(abandon).toHaveBeenCalledOnce();
  });

  it("falls back when the pool never answers", async () => {
    const choice = await chooseEnvelopeBackend({ supported: true, probe: () => new Promise(() => {}), timeoutMs: 10 });
    expect(choice).toMatchObject({ backend: "indexeddb", reason: "failed" });
  });

  it("reads only the IndexedDB override", () => {
    expect(readEnvelopeBackendOverride({ getItem: () => "indexeddb" })).toBe("indexeddb");
    expect(readEnvelopeBackendOverride({ getItem: () => "sqlite" })).toBeUndefined();
    expect(readEnvelopeBackendOverride({ getItem: () => { throw new Error("denied"); } })).toBeUndefined();
  });
});

describe("SQLite envelope file cleanup", () => {
  const account = "a".repeat(64);
  const file = (community: string, open = false, touched = false) => ({ name: envelopeFileName(account, community), open, touched });

  it("deletes untouched non-member files and checks ones used this session", () => {
    const result = classifyEnvelopeFiles({
      account,
      members: new Set(["member"]),
      cleaning: new Set(["cleaning"]),
      files: [
        file("member"), file("cleaning"), file("open", true, true), file("left-earlier"), file("left-now", false, true),
        { name: envelopeFileName("b".repeat(64), "other-account"), open: false, touched: false },
      ],
    });
    expect(result.stale).toEqual([envelopeFileName(account, "left-earlier")]);
    expect(result.check).toEqual([{ name: envelopeFileName(account, "left-now"), communityId: "left-now" }]);
  });
});
