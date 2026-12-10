import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Media, type ConcordClient } from "@applesauce/concord";
import { BehaviorSubject } from "rxjs";
import { attachMediaGc, createMediaTransport, createMediaURLScope, retireLegacyImageCache, revokeAccountMedia } from "../src/services/concord-media";
import { MAX_ATTACHMENT_DOWNLOAD_BYTES } from "../src/helpers/media-policy";
import { authorizedMediaSlides } from "../src/helpers/media-slides";

afterEach(() => {
  revokeAccountMedia("alice");
  revokeAccountMedia("bob");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("app-owned Concord media rendering lifecycle", () => {
  it("drops decoded lightbox slides on access/visibility loss and replacement", () => {
    const slides = [{ src: "blob:old-private" }, { src: "blob:still-authorized" }];
    expect(authorizedMediaSlides(slides, ["blob:still-authorized"])).toEqual([slides[1]]);
    expect(authorizedMediaSlides(slides, [])).toEqual([]);
    expect(authorizedMediaSlides(slides, ["blob:new-private-scope"])).toEqual([]);
  });

  function mockURLs() {
    const create = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:verified");
    const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    return { create, revoke };
  }

  it("revokes on unmount, aborts reads and refuses late plaintext results", () => {
    const { create, revoke } = mockURLs();
    const retired = vi.fn();
    const scope = createMediaURLScope("alice", "community", retired);
    expect(scope.create(new Blob(["verified"]))).toBe("blob:verified");
    scope.dispose();
    scope.dispose();
    expect(scope.signal.aborted).toBe(true);
    expect(revoke).toHaveBeenCalledExactlyOnceWith("blob:verified");
    expect(scope.create(new Blob(["late"]))).toBeNull();
    expect(create).toHaveBeenCalledTimes(1);
    expect(retired).toHaveBeenCalledTimes(1);
  });

  it("account logout cannot reuse URLs or cancel another account's media", () => {
    const { revoke } = mockURLs();
    const alice = createMediaURLScope("alice", "community");
    const bob = createMediaURLScope("bob", "community");
    alice.create(new Blob(["alice"]));
    bob.create(new Blob(["bob"]));
    revokeAccountMedia("alice");
    expect(alice.signal.aborted).toBe(true);
    expect(bob.signal.aborted).toBe(false);
    expect(revoke).toHaveBeenCalledTimes(1);
    expect(alice.create(new Blob(["late"]))).toBeNull();
  });

  it("leaving a community revokes its mounted media; provider teardown retires the rest", () => {
    mockURLs();
    const community = { material: { community_id: "joined" } };
    const communities$ = new BehaviorSubject([community]);
    const detach = attachMediaGc({ communities$ } as unknown as ConcordClient, "alice");
    const scope = createMediaURLScope("alice", "joined");
    scope.create(new Blob(["secret"]));
    communities$.next([]);
    expect(scope.signal.aborted).toBe(true);
    const another = createMediaURLScope("alice", "other");
    detach();
    expect(another.signal.aborted).toBe(true);
  });

  it("deletes only the named legacy plaintext cache and never imports entries", async () => {
    const remove = vi.fn().mockResolvedValue(true);
    await retireLegacyImageCache({ delete: remove });
    expect(remove).toHaveBeenCalledExactlyOnceWith("concord-images");
  });
});

describe("media transport over the SDK fetch transport", () => {
  it("rejects credentials, non-http schemes, invalid URLs and refused hosts before fetching", async () => {
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    const transport = createMediaTransport();
    const options = { signal: new AbortController().signal, maxBytes: 1024 };
    for (const url of ["https://user:pass@blossom.band/file", "file:///cipher", "not a URL"]) {
      await expect(transport(url, options)).rejects.toThrow();
    }
    await expect(transport("https://localhost/cipher", options)).rejects.toMatchObject({ name: "ConcordMediaRefused" });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("downloads from any public origin with private fetch options and the byte limit", async () => {
    const fetcher = vi.fn().mockImplementation(() => Promise.resolve(new Response(new Uint8Array([1, 2, 3]))));
    vi.stubGlobal("fetch", fetcher);
    const signal = new AbortController().signal;
    const transport = createMediaTransport();
    for (const url of ["https://custom.example/cipher", "https://another.example/media"]) {
      expect(await transport(url, { signal, maxBytes: 3 })).toEqual(new Uint8Array([1, 2, 3]));
    }
    expect(fetcher).toHaveBeenCalledWith("https://custom.example/cipher", {
      signal, credentials: "omit", referrerPolicy: "no-referrer", redirect: "error",
    });
    await expect(transport("https://custom.example/cipher", { signal, maxBytes: 2 }))
      .rejects.toMatchObject({ name: "ConcordMediaTooLarge" });
  });

  it("applies a supplied network policy", async () => {
    vi.stubGlobal("fetch", vi.fn().mockImplementation(() => Promise.resolve(new Response(new Uint8Array([1])))));
    const transport = createMediaTransport((url) => url.hostname === "nas.lan");
    const options = { signal: new AbortController().signal, maxBytes: 1 };
    expect(await transport("http://nas.lan/cipher", options)).toEqual(new Uint8Array([1]));
    await expect(transport("https://custom.example/cipher", options)).rejects.toMatchObject({ name: "ConcordMediaRefused" });
  });
});

describe("SDK media limits and ciphertext storage", () => {
  it("keeps a bounded download cap for legacy files above the SDK upload limit", () => {
    expect(MAX_ATTACHMENT_DOWNLOAD_BYTES).toBe(128 * 1024 * 1024);
    expect(MAX_ATTACHMENT_DOWNLOAD_BYTES).toBeGreaterThan(Media.MAX_UPLOAD_BYTES);
  });

  it("uses the SDK's account-scoped encrypted stores with awaited close and erasure", async () => {
    vi.stubGlobal("indexedDB", new IDBFactory());
    const alice = Media.createIndexedDBMediaStoreFactory("aa".repeat(32));
    const bob = Media.createIndexedDBMediaStoreFactory("bb".repeat(32));
    try {
      await alice("community", { kind: "private-channel", channelId: "private" }).put("descriptor", new Uint8Array([1]));
      await bob("community", { kind: "private-channel", channelId: "private" }).put("descriptor", new Uint8Array([2]));
      await alice.close();
      await alice.deleteAll();
      expect(await bob("community", { kind: "private-channel", channelId: "private" }).get("descriptor")).toEqual(new Uint8Array([2]));
      const names = (await indexedDB.databases()).map(({ name }) => name);
      expect(names.some((name) => name?.includes("aa".repeat(32)))).toBe(false);
    } finally {
      await alice.close();
      await bob.deleteAll();
    }
  });
});
