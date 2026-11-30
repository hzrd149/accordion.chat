import { describe, expect, it } from "vitest";
import type { ChannelMetadata } from "@applesauce/concord";
import type { CategoryDocument } from "@applesauce/concord/helpers";
import { arrangeLayout, isLayoutClean, planLayout, UNCATEGORIZED, type LayoutDraft } from "./channel-layout-draft";

const cat = (n: number) => n.toString(16).padStart(64, "0");
const channel = (id: string, name: string, extra: Partial<ChannelMetadata> = {}): ChannelMetadata => ({
  channel_id: id, name, private: false, ...extra,
});
const category = (n: number, name: string, position?: string): CategoryDocument => ({
  id: cat(n), name, position, deleted: false, fields: {},
});
const categories = [category(1, "One", "A"), category(2, "Two", "B")];
const channels = [
  channel("a", "a", { position: "A" }),
  channel("b", "b", { position: "B" }),
  channel("c", "c", { category: cat(1) }),
];
const ids = (layout: ReturnType<typeof arrangeLayout>) => layout.groups.map((g) => g.channels.map((c) => c.channel_id));

/** Apply a plan's writes, then read the saved layout back. */
function save(draft: LayoutDraft, movable?: (c: ChannelMetadata) => boolean) {
  const plan = planLayout(channels, categories, draft, movable);
  const cats = categories.map((c) => ({ ...c, position: plan.categories.find((w) => w.id === c.id)?.position ?? c.position }));
  cats.sort((x, y) => (x.position! < y.position! ? -1 : 1));
  const chans = channels.map((c) => {
    const write = plan.channels.find((w) => w.id === c.channel_id);
    if (!write) return c;
    const next = { ...c, position: write.position ?? c.position };
    if (write.category !== undefined) next.category = write.category ?? undefined;
    return next;
  });
  return { plan, layout: arrangeLayout(chans, cats) };
}

describe("arrangeLayout", () => {
  it("lays the draft over the live layout", () => {
    expect(ids(arrangeLayout(channels, categories))).toEqual([["a", "b"], ["c"], []]);
    const draft = { order: { [UNCATEGORIZED]: ["b"] }, channelCategory: { a: cat(2) }, categories: [cat(2)] };
    const layout = arrangeLayout(channels, categories, draft);
    expect(layout.categories.map((c) => c.name)).toEqual(["Two", "One"]);
    expect(ids(layout)).toEqual([["b"], ["a"], ["c"]]);
  });

  it("keeps channels created after the draft and drops deleted ones", () => {
    const draft = { order: { [UNCATEGORIZED]: ["gone", "b", "a"] } };
    expect(ids(arrangeLayout([...channels, channel("d", "d")], categories, draft))[0]).toEqual(["b", "a", "d"]);
  });
});

describe("planLayout", () => {
  it("is clean and empty without changes", () => {
    expect(isLayoutClean(channels, categories, {})).toBe(true);
    expect(isLayoutClean(channels, categories, { order: { [UNCATEGORIZED]: ["a", "b"] } })).toBe(true);
    expect(planLayout(channels, categories, {})).toEqual({ categories: [], channels: [] });
  });

  it("reaches the drafted layout with SDK-planned keys", () => {
    const draft = { channelCategory: { a: cat(1) }, order: { [cat(1)]: ["c", "a"] }, categories: [cat(2), cat(1)] };
    expect(isLayoutClean(channels, categories, draft)).toBe(false);
    const { plan, layout } = save(draft);
    expect(plan.categories).toHaveLength(1);
    expect(plan.channels.find((w) => w.id === "a")?.category).toBe(cat(1));
    expect(layout.categories.map((c) => c.id)).toEqual([cat(2), cat(1)]);
    expect(ids(layout)).toEqual([["b"], [], ["c", "a"]]);
  });

  it("unfiles with null and reorders within a group", () => {
    const { plan, layout } = save({ channelCategory: { c: UNCATEGORIZED }, order: { [UNCATEGORIZED]: ["c", "b", "a"] } });
    expect(plan.channels.find((w) => w.id === "c")?.category).toBeNull();
    expect(ids(layout)).toEqual([["c", "b", "a"], [], []]);
  });

  it("never writes an unmovable channel", () => {
    const { plan } = save({ order: { [UNCATEGORIZED]: ["b", "a"] } }, (c) => c.channel_id !== "a");
    expect(plan.channels.some((w) => w.id === "a")).toBe(false);
  });
});
