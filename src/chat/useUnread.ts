// Channel unread state, read from Concord's local read state: sidebar badges,
// read-through marking of the open channel, and the "new messages" divider.

import { useEffect, useMemo, useState } from "react";
import { use$ } from "applesauce-react/hooks";
import { take } from "rxjs";
import type { ChannelUnread, CommunityUnread, ConcordCommunity, UnreadCount } from "@applesauce/concord";
import type { ChatMessage } from "./fold";

/** The community's per-channel badges and totals, or undefined before the first local read. */
export function useCommunityUnread(community: ConcordCommunity | undefined): CommunityUnread | undefined {
  return use$(community?.unread$);
}

/** A badge label: the SDK caps counts, shown as 99+. */
export function unreadLabel(count: UnreadCount): string {
  return count.capped || count.count > 99 ? "99+" : String(count.count);
}

/** Whether a channel summary still holds anything to acknowledge. */
function hasUnread(summary: ChannelUnread): boolean {
  return summary.messages.count > 0 || summary.mentions.count > 0 || summary.threadReplies.count > 0;
}

/** Whether the window currently has focus. */
function useWindowFocused(): boolean {
  const [focused, setFocused] = useState(() => document.hasFocus());
  useEffect(() => {
    const onChange = () => setFocused(document.hasFocus());
    window.addEventListener("focus", onChange);
    window.addEventListener("blur", onChange);
    return () => {
      window.removeEventListener("focus", onChange);
      window.removeEventListener("blur", onChange);
    };
  }, []);
  return focused;
}

/** Boundaries already handed to markRead, so a re-render never writes twice. */
const marked = new WeakSet<object>();

/**
 * Read-through: while the open channel is focused and its newest message is on
 * screen, acknowledge everything its unread summary covers. A backgrounded tab
 * or a reader scrolled up into history leaves new arrivals unread.
 */
export function useMarkRead(community: ConcordCommunity | undefined, channelId: string, active: boolean) {
  const focused = useWindowFocused();
  const summary = use$(() => community?.getChannel(channelId)?.unread$, [community, channelId]);
  useEffect(() => {
    if (!active || !focused || !summary || !hasUnread(summary) || marked.has(summary.readBoundary)) return;
    const channel = community?.getChannel(channelId);
    if (!channel) return;
    marked.add(summary.readBoundary);
    channel.markRead(summary.readBoundary).catch((error: unknown) => {
      marked.delete(summary.readBoundary);
      console.warn("Could not mark channel read", error);
    });
  }, [community, channelId, active, focused, summary]);
}

interface Frozen {
  key: string;
  ids?: ReadonlySet<string>;
}

/**
 * The message to draw the "new messages" divider above, and whether the unread
 * set it uses has been captured. The set is frozen at entry: marking the
 * channel read must not erase the divider, and messages arriving during the
 * visit never get one. Callers hold `useMarkRead` until `captured`.
 */
export function useNewMessagesDivider(
  community: ConcordCommunity | undefined,
  channelId: string,
  messages: ChatMessage[],
): { dividerId?: string; captured: boolean } {
  const key = `${community?.communityId ?? ""}:${channelId}`;
  const [frozen, setFrozen] = useState<Frozen>({ key });
  if (frozen.key !== key) setFrozen({ key });

  const captured = frozen.key === key && frozen.ids !== undefined;
  useEffect(() => {
    const channel = community?.getChannel(channelId);
    if (!channel) return;
    const sub = channel.unreadMessages$().pipe(take(1)).subscribe((rows) => {
      setFrozen((current) => current.key === key && !current.ids
        ? { key, ids: new Set(rows.map((row) => row.rumor.id)) }
        : current);
    });
    return () => sub.unsubscribe();
  }, [community, channelId, key]);

  const ids = captured ? frozen.ids : undefined;
  const dividerId = useMemo(
    () => ids?.size ? messages.find((m) => !m.deleted && ids.has(m.id))?.id : undefined,
    [messages, ids],
  );
  return { dividerId, captured };
}
