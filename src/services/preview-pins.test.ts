import { beforeEach, describe, expect, it, vi } from "vitest";
import { BehaviorSubject, Subject } from "rxjs";
import type { ConcordClient } from "@applesauce/concord";
import { PREVIEW_PINS_KEY, parsePreviewPins, serializePreviewPins } from "../helpers/preview-pins";
import type { BundleState } from "./invite-bundles";

type FakePreview = { bundle: { community_id: string; name: string }; link?: string; client: unknown };
const previews = new Map<string, FakePreview>();
const opened: Array<{ cid: string; link?: string }> = [];
const resolutions: Array<{ link: string; fresh?: boolean; results: Subject<BundleState> }> = [];

vi.mock("./community-preview", () => ({
  getPreview: (cid: string) => previews.get(cid),
  openPreview: (client: unknown, bundle: { community_id: string; name: string }, link?: string) => {
    opened.push({ cid: bundle.community_id, link });
    previews.set(bundle.community_id, { bundle, link, client });
    return bundle.community_id;
  },
}));
vi.mock("./invite-bundles", () => ({
  resolveBundle: (link: string, options?: { fresh?: boolean }) => {
    const results = new Subject<BundleState>();
    resolutions.push({ link, fresh: options?.fresh, results });
    return results.asObservable();
  },
}));

const { attachPreviewPins, getPreviewPin, openPinnedPreview, pinPreview, previewPins$, unpinPreview } = await import("./preview-pins");

function memoryStorage(initial?: string) {
  const values = new Map<string, string>();
  if (initial) values.set(PREVIEW_PINS_KEY, initial);
  return {
    values,
    getItem: vi.fn(async (key: string) => values.get(key) ?? null),
    setItem: vi.fn(async (key: string, value: string) => { values.set(key, value); }),
    removeItem: vi.fn(async (key: string) => { values.delete(key); }),
  };
}

function fakeClient(joined: string[] = []) {
  const ids = new Set(joined);
  const communities$ = new BehaviorSubject<unknown[]>([]);
  const client = {
    communities$,
    getCommunity: (cid: string) => (ids.has(cid) ? { communityId: cid } : undefined),
    join(cid: string) {
      ids.add(cid);
      communities$.next([...ids]);
    },
  };
  return client as typeof client & ConcordClient;
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const stored = (storage: ReturnType<typeof memoryStorage>) => parsePreviewPins(storage.values.get(PREVIEW_PINS_KEY));
const bundle = (cid: string, name = cid) => ({ community_id: cid, name }) as never;

beforeEach(() => {
  previews.clear();
  opened.length = 0;
  resolutions.length = 0;
});

describe("preview pin helpers", () => {
  it("round-trips pins oldest first and drops malformed entries", () => {
    const json = serializePreviewPins([
      { cid: "b", link: "lb", name: "B", pinnedAt: 2 },
      { cid: "a", link: "la", name: "A", pinnedAt: 1 },
    ]);
    expect(parsePreviewPins(json).map((pin) => pin.cid)).toEqual(["a", "b"]);
    expect(parsePreviewPins("not json")).toEqual([]);
    expect(parsePreviewPins(JSON.stringify([{ cid: "x" }, { cid: "a", link: "l", name: "A", pinnedAt: 1, extra: "secret" }])))
      .toEqual([{ cid: "a", link: "l", name: "A", pinnedAt: 1 }]);
  });
});

describe("preview pins service", () => {
  it("pins an open preview's link and unpins it", async () => {
    const client = fakeClient();
    const storage = memoryStorage();
    const session = attachPreviewPins(client, storage);
    previews.set("c1", { bundle: { community_id: "c1", name: "One" }, link: "link-1", client });
    await pinPreview("c1");
    expect(stored(storage)).toEqual([expect.objectContaining({ cid: "c1", link: "link-1", name: "One" })]);
    expect(getPreviewPin("c1")?.link).toBe("link-1");
    await unpinPreview("c1");
    expect(storage.values.has(PREVIEW_PINS_KEY)).toBe(false);
    expect(getPreviewPin("c1")).toBeUndefined();
    session.unsubscribe();
  });

  it("refuses to pin a preview without a link", async () => {
    const client = fakeClient();
    const session = attachPreviewPins(client, memoryStorage());
    previews.set("c1", { bundle: { community_id: "c1", name: "One" }, client });
    await expect(pinPreview("c1")).rejects.toThrow(/invite link/);
    session.unsubscribe();
  });

  it("restores pins after a reload without opening them", async () => {
    const storage = memoryStorage(serializePreviewPins([{ cid: "c1", link: "link-1", name: "One", pinnedAt: 1 }]));
    const client = fakeClient();
    const session = attachPreviewPins(client, storage);
    await flush();
    expect(getPreviewPin("c1")?.name).toBe("One");
    expect(resolutions).toHaveLength(0);
    expect(opened).toHaveLength(0);
    session.unsubscribe();
    expect(getPreviewPin("c1")).toBeUndefined();
  });

  it("reopens a pinned preview by resolving its link freshly", async () => {
    const storage = memoryStorage(serializePreviewPins([{ cid: "c1", link: "link-1", name: "One", pinnedAt: 1 }]));
    const client = fakeClient();
    const session = attachPreviewPins(client, storage);
    await flush();
    openPinnedPreview("c1");
    expect(resolutions).toEqual([expect.objectContaining({ link: "link-1", fresh: true })]);
    let resolution: unknown;
    const watch = previewPins$.subscribe((value) => { resolution = value.resolution.get("c1"); });
    expect(resolution).toBe("loading");
    resolutions[0].results.next({ status: "ready", bundle: bundle("c1"), expired: false });
    expect(opened).toEqual([{ cid: "c1", link: "link-1" }]);
    expect(resolution).toBeUndefined();
    watch.unsubscribe();
    session.unsubscribe();
  });

  it("records a revoked invite and retries only when asked", async () => {
    const storage = memoryStorage(serializePreviewPins([{ cid: "c1", link: "link-1", name: "One", pinnedAt: 1 }]));
    const session = attachPreviewPins(fakeClient(), storage);
    await flush();
    openPinnedPreview("c1");
    resolutions[0].results.next({ status: "revoked" });
    let resolution: unknown;
    previewPins$.subscribe((value) => { resolution = value.resolution.get("c1"); }).unsubscribe();
    expect(resolution).toBe("revoked");
    openPinnedPreview("c1");
    expect(resolutions).toHaveLength(1);
    openPinnedPreview("c1", { retry: true });
    expect(resolutions).toHaveLength(2);
    // A bundle for another community never opens under this pin.
    resolutions[1].results.next({ status: "ready", bundle: bundle("other"), expired: false });
    expect(opened).toHaveLength(0);
    session.unsubscribe();
  });

  it("drops the pin once the community is joined", async () => {
    const client = fakeClient();
    const storage = memoryStorage(serializePreviewPins([{ cid: "c1", link: "link-1", name: "One", pinnedAt: 1 }]));
    const session = attachPreviewPins(client, storage);
    await flush();
    expect(getPreviewPin("c1")).toBeDefined();
    client.join("c1");
    await flush();
    expect(getPreviewPin("c1")).toBeUndefined();
    expect(storage.values.has(PREVIEW_PINS_KEY)).toBe(false);
    session.unsubscribe();
  });

  it("silently drops stored pins of communities already joined", async () => {
    const storage = memoryStorage(serializePreviewPins([
      { cid: "c1", link: "link-1", name: "One", pinnedAt: 1 },
      { cid: "c2", link: "link-2", name: "Two", pinnedAt: 2 },
    ]));
    const session = attachPreviewPins(fakeClient(["c1"]), storage);
    await flush();
    expect(getPreviewPin("c1")).toBeUndefined();
    expect(stored(storage).map((pin) => pin.cid)).toEqual(["c2"]);
    session.unsubscribe();
  });

  it("keeps pins per account session", async () => {
    const storage = memoryStorage(serializePreviewPins([{ cid: "c1", link: "link-1", name: "One", pinnedAt: 1 }]));
    const first = attachPreviewPins(fakeClient(), storage);
    await flush();
    first.unsubscribe();
    const second = attachPreviewPins(fakeClient(), memoryStorage());
    await flush();
    expect(getPreviewPin("c1")).toBeUndefined();
    second.unsubscribe();
    // The retired session writes nothing more.
    expect(storage.setItem).not.toHaveBeenCalled();
  });
});
