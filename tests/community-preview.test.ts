import { BehaviorSubject } from "rxjs";
import { describe, expect, it, vi } from "vitest";
import type { ConcordClient, InviteBundle } from "@applesauce/concord";

const disposed: string[] = [];
/** Per-community `start()` outcomes; a pending deferred lets a test settle it later. */
const starts = new Map<string, Promise<void>>();
function deferred() {
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((_, r) => { reject = r; });
  return { promise, reject };
}

vi.mock("@applesauce/concord", () => ({
  logger: { extend: () => () => undefined },
  ConcordCommunity: class {
    communityId: string;
    constructor(options: { material: { community_id: string } }) { this.communityId = options.material.community_id; }
    start() { return starts.get(this.communityId) ?? Promise.resolve(); }
    dispose() { disposed.push(this.communityId); }
  },
}));
vi.mock("../src/nostr", () => ({ eventStore: {}, pool: {} }));
vi.mock("../src/services/concord-media", () => ({ createMediaTransport: () => ({}) }));
vi.mock("../src/helpers/preview-material", () => ({
  previewMaterial: (bundle: InviteBundle) => ({ community_id: bundle.community_id }),
}));

const { closeAllPreviews, closePreview, communityPreviews$, getPreview, joinPreview, openPreview } =
  await import("../src/services/community-preview");

function fakeClient() {
  const joined = new Set<string>();
  const communities$ = new BehaviorSubject<unknown[]>([]);
  const client = {
    signer: {},
    pubkey: "me",
    communities$,
    getCommunity: (cid: string) => (joined.has(cid) ? { communityId: cid } : undefined),
    joinByBundle: vi.fn(async (bundle: InviteBundle) => {
      joined.add(bundle.community_id);
      communities$.next([...joined]);
      return { communityId: bundle.community_id };
    }),
    join(cid: string) { joined.add(cid); communities$.next([...joined]); },
  };
  return client as unknown as ConcordClient & { join(cid: string): void; joinByBundle: ReturnType<typeof vi.fn> };
}
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const bundle = (cid: string) => ({ community_id: cid }) as InviteBundle;
const ids = () => {
  let value: string[] = [];
  communityPreviews$.subscribe((previews) => { value = [...previews.keys()]; }).unsubscribe();
  return value;
};

describe("community previews", () => {
  it("keeps several previews open and closes them one at a time or all at once", () => {
    const client = fakeClient();
    expect(openPreview(client, bundle("a"))).toBe("a");
    const a = getPreview("a");
    openPreview(client, bundle("b"));
    openPreview(client, bundle("c"));
    expect(ids()).toEqual(["a", "b", "c"]);
    openPreview(client, bundle("a"));
    expect(getPreview("a")).toBe(a);

    disposed.length = 0;
    closePreview("b");
    expect(ids()).toEqual(["a", "c"]);
    expect(disposed).toEqual(["b"]);

    closeAllPreviews();
    expect(ids()).toEqual([]);
    expect(disposed).toEqual(["b", "a", "c"]);
  });

  it("joins one preview and drops previews joined by another route", async () => {
    const client = fakeClient();
    openPreview(client, bundle("a"));
    openPreview(client, bundle("b"));
    await expect(joinPreview("a")).resolves.toBe("a");
    expect(client.joinByBundle).toHaveBeenCalledWith(bundle("a"));
    expect(ids()).toEqual(["b"]);

    client.join("b");
    expect(ids()).toEqual([]);
    expect(openPreview(client, bundle("b"))).toBe("b");
    expect(ids()).toEqual([]);
  });

  it("records a failed start on the preview", async () => {
    const start = deferred();
    starts.set("fail", start.promise);
    openPreview(fakeClient(), bundle("fail"));
    expect(getPreview("fail")?.error).toBeUndefined();
    start.reject(new Error("relay down"));
    await flush();
    expect(getPreview("fail")?.error).toBe("relay down");
    closePreview("fail");
    starts.clear();
  });

  it("ignores a failed start once its preview was closed or reopened", async () => {
    const client = fakeClient();
    const closed = deferred();
    starts.set("x", closed.promise);
    openPreview(client, bundle("x"));
    closePreview("x");
    closed.reject(new Error("stale"));
    await flush();
    expect(getPreview("x")).toBeUndefined();

    const stale = deferred();
    starts.set("x", stale.promise);
    openPreview(client, bundle("x"));
    closePreview("x");
    starts.delete("x");
    openPreview(client, bundle("x"));
    const reopened = getPreview("x");
    stale.reject(new Error("stale"));
    await flush();
    expect(getPreview("x")).toBe(reopened);
    expect(getPreview("x")?.error).toBeUndefined();
    closePreview("x");
    starts.clear();
  });

  it("replaces another account's preview of the same community", () => {
    const first = fakeClient();
    const second = fakeClient();
    openPreview(first, bundle("shared"));
    const old = getPreview("shared")!;
    disposed.length = 0;
    openPreview(second, bundle("shared"));
    const current = getPreview("shared")!;
    expect(current.client).toBe(second);
    expect(current.community).not.toBe(old.community);
    expect(disposed).toEqual(["shared"]);
    // Joining under the old account leaves the new account's preview alone.
    (first as ReturnType<typeof fakeClient>).join("shared");
    expect(getPreview("shared")).toBe(current);
    closePreview("shared");
  });

  it("keeps the preview open when joining fails", async () => {
    const client = fakeClient();
    openPreview(client, bundle("stay"));
    const preview = getPreview("stay");
    client.joinByBundle.mockRejectedValueOnce(new Error("offline"));
    await expect(joinPreview("stay")).rejects.toThrow("offline");
    expect(getPreview("stay")).toBe(preview);
    expect(ids()).toContain("stay");
    closePreview("stay");
  });
});
