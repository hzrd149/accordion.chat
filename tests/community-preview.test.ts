import { BehaviorSubject } from "rxjs";
import { describe, expect, it, vi } from "vitest";
import type { ConcordClient, InviteBundle } from "@applesauce/concord";

const disposed: string[] = [];

vi.mock("@applesauce/concord", () => ({
  logger: { extend: () => () => undefined },
  ConcordCommunity: class {
    communityId: string;
    constructor(options: { material: { community_id: string } }) { this.communityId = options.material.community_id; }
    start() { return Promise.resolve(); }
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
});
