import type { ChannelMetadata } from "@applesauce/concord";
import {
  arrangeChannels, planCategoryMove, planChannelMove,
  type CategoryDocument, type SidebarPlacement, type SidebarPositionEdit,
} from "@applesauce/concord/helpers";

// An unsaved rearrangement of the channel list: category order, channel order
// within each group, and which category each channel sits in. The draft only
// records intent; it is laid over the live SDK arrangement on every render, so
// channels and categories created or deleted meanwhile still show up (or drop
// out), and a partially failed save leaves exactly the unsaved remainder.

/** Group key of the uncategorized group. */
export const UNCATEGORIZED = "";

export interface LayoutDraft {
  /** Category ids in their intended order. */
  categories?: readonly string[];
  /** Intended category per channel id (UNCATEGORIZED for none). */
  channelCategory?: Readonly<Record<string, string>>;
  /** Intended channel order per group key. */
  order?: Readonly<Record<string, readonly string[]>>;
}

export interface LayoutGroup<T extends ChannelMetadata> {
  /** Undefined for the uncategorized group, which always comes first. */
  category?: CategoryDocument;
  channels: T[];
}

export interface Layout<T extends ChannelMetadata> {
  categories: CategoryDocument[];
  /** Every group, the uncategorized and empty ones included. */
  groups: LayoutGroup<T>[];
}

/** `live` reordered so the ids in `intended` come first, in that order. */
function overlay<T>(live: readonly T[], id: (item: T) => string, intended?: readonly string[]): T[] {
  if (!intended?.length) return [...live];
  const byId = new Map(live.map((item) => [id(item), item]));
  const placed = intended.flatMap((key) => (byId.has(key) ? [byId.get(key)!] : []));
  const seen = new Set(placed.map(id));
  return [...placed, ...live.filter((item) => !seen.has(id(item)))];
}

export function groupKey(group: { category?: CategoryDocument }): string {
  return group.category?.id ?? UNCATEGORIZED;
}

/**
 * The live layout with `draft` applied (pass no draft for the saved layout).
 * `categories` are the SDK's live, sorted `categories$`.
 */
export function arrangeLayout<T extends ChannelMetadata>(
  channels: readonly T[],
  categories: readonly CategoryDocument[],
  draft: LayoutDraft = {},
): Layout<T> {
  const byGroup = new Map<string, T[]>([[UNCATEGORIZED, []], ...categories.map((c) => [c.id, []] as [string, T[]])]);
  for (const group of arrangeChannels(channels, categories, { includeEmpty: true })) {
    for (const channel of group.channels) {
      const wanted = draft.channelCategory?.[channel.channel_id];
      byGroup.get(wanted !== undefined && byGroup.has(wanted) ? wanted : groupKey(group))!.push(channel);
    }
  }
  const ordered = overlay(categories, (c) => c.id, draft.categories);
  const group = (key: string) => overlay(byGroup.get(key)!, (c) => c.channel_id, draft.order?.[key]);
  return {
    categories: ordered,
    groups: [
      { channels: group(UNCATEGORIZED) },
      ...ordered.map((category) => ({ category, channels: group(category.id) })),
    ],
  };
}

function layoutIds(layout: Layout<ChannelMetadata>): string {
  return JSON.stringify([layout.categories.map((c) => c.id), layout.groups.map((g) => g.channels.map((c) => c.channel_id))]);
}

/** True when the draft changes nothing about the saved layout. */
export function isLayoutClean(channels: readonly ChannelMetadata[], categories: readonly CategoryDocument[], draft: LayoutDraft): boolean {
  return layoutIds(arrangeLayout(channels, categories)) === layoutIds(arrangeLayout(channels, categories, draft));
}

export interface ChannelWrite {
  id: string;
  /** Present when the category changes; null unfiles the channel. */
  category?: string | null;
  position?: string;
}

export interface LayoutPlan {
  categories: SidebarPositionEdit[];
  channels: ChannelWrite[];
}

/** Move each id directly after the previous one (the first before the second), so the group ends in `ids` order. */
function placeInOrder(ids: readonly string[], move: (id: string, placement: SidebarPlacement) => void) {
  ids.forEach((id, i) => move(id, i === 0 ? (ids.length > 1 ? { before: ids[1] } : {}) : { after: ids[i - 1] }));
}

/**
 * The edits that make the saved layout match the draft, planned with the SDK's
 * sidebar planners on a local copy so each step sees the previous step's keys.
 * Channels failing `movable` (sealed private channels) are left untouched, as
 * the SDK leaves them out of every group.
 */
export function planLayout<T extends ChannelMetadata>(
  channels: readonly T[],
  categories: readonly CategoryDocument[],
  draft: LayoutDraft,
  movable: (channel: T) => boolean = () => true,
): LayoutPlan {
  const saved = arrangeLayout(channels, categories);
  const target = arrangeLayout(channels, categories, draft);

  const cats = categories.map((c) => ({ ...c }));
  const catWrites = new Map<string, string>();
  placeInOrder(target.categories.map((c) => c.id), (id, placement) => {
    for (const edit of planCategoryMove(cats, id, placement)) {
      cats.find((c) => c.id === edit.id)!.position = edit.position;
      catWrites.set(edit.id, edit.position);
    }
  });

  const savedKey = new Map(saved.groups.flatMap((g) => g.channels.map((c) => [c.channel_id, groupKey(g)] as const)));
  const sim = new Map<string, ChannelMetadata & { key: string }>();
  const writes = new Map<string, ChannelWrite>();
  for (const group of target.groups) {
    const key = groupKey(group);
    for (const channel of group.channels) {
      if (!movable(channel)) continue;
      sim.set(channel.channel_id, { ...channel, key });
      if (savedKey.get(channel.channel_id) !== key) writes.set(channel.channel_id, { id: channel.channel_id, category: key || null });
    }
  }
  for (const group of target.groups) {
    const key = groupKey(group);
    const members = () => [...sim.values()].filter((c) => c.key === key);
    placeInOrder(group.channels.filter(movable).map((c) => c.channel_id), (id, placement) => {
      for (const edit of planChannelMove(members(), id, placement)) {
        sim.get(edit.id)!.position = edit.position;
        writes.set(edit.id, { ...writes.get(edit.id), id: edit.id, position: edit.position });
      }
    });
  }
  return {
    categories: [...catWrites].map(([id, position]) => ({ id, position })),
    channels: [...writes.values()],
  };
}
