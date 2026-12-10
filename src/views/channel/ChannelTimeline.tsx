import { memo, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from "react";
import { markdownPreview } from "../../helpers/markdown";
import { useVirtualizer, type Virtualizer, type VirtualizerOptions } from "@tanstack/react-virtual";
import { Hand } from "lucide-react";
import { groupMessages } from "../../helpers/util";
import { useDevMode } from "../../hooks/use-dev-mode";
import type { Emoji } from "../../helpers/emoji";
import type { ChatMessage } from "../../chat/fold";
import type { ConcordCommunity } from "@applesauce/concord";
import { ChannelMessage } from "./ChannelMessage";
import type { ReplyTarget } from "./types";
import { createMessageHeightCache } from "../../helpers/message-heights";
import { MeasuredMessage } from "../../components/MeasuredMessage";

/** A replied-to message as one line of plain text. */
const previewOf = (content: string | undefined) => content === undefined ? "message" : markdownPreview(content) || "message";

export interface ChannelTimelineHandle {
  scrollToMessage(id: string, align?: "start" | "center"): boolean;
}

// The "new messages" line: where you stopped reading last visit. Frozen for the
// duration of the visit by useNewMessagesDivider, so it stays put while you read.
function NewMessagesDivider() {
  return (
    <div className="flex items-center gap-2 px-4 py-1 select-none" data-new-divider>
      <div className="flex-1 h-px bg-error" />
      <span className="text-error text-[10px] font-bold uppercase tracking-wide">New</span>
    </div>
  );
}

const HISTORY_STATUS_HEIGHT = 40;
const BOTTOM_GAP = 16;
const AT_BOTTOM = 80;

type ChatVirtualizer = Virtualizer<HTMLDivElement, HTMLDivElement>;

// The scroller is `flex-col-reverse`, so the browser starts it at the newest
// message and its scrollTop runs from 0 at the bottom to negative values going
// up. The virtualizer works in distance from the bottom instead: index 0 is the
// newest row, offset = -scrollTop. Older pages then append past the end without
// moving the reader.
const observeFromBottom: VirtualizerOptions<HTMLDivElement, HTMLDivElement>["observeElementOffset"] = (instance, cb) => {
  const el = instance.scrollElement;
  if (!el) return;
  let idle: ReturnType<typeof setTimeout> | undefined;
  const scrolling = () => {
    cb(-el.scrollTop, true);
    clearTimeout(idle);
    idle = setTimeout(() => cb(-el.scrollTop, false), 150);
  };
  el.addEventListener("scroll", scrolling, { passive: true });
  return () => {
    clearTimeout(idle);
    el.removeEventListener("scroll", scrolling);
  };
};
const scrollFromBottom: VirtualizerOptions<HTMLDivElement, HTMLDivElement>["scrollToFn"] = (offset, { adjustments = 0, behavior }, instance) => {
  instance.scrollElement?.scrollTo({ top: -(offset + adjustments), behavior });
};

export const ChannelTimeline = memo(function ChannelTimeline({
  ref,
  messages,
  channelName,
  ownerPubkey,
  myPubkey,
  canWrite,
  community,
  channelId,
  dividerId,
  favorites,
  quickReactions,
  onReply,
  onJumpToMessage,
  onThread,
  onAtBottomChange,
  historyLoading,
  historyLocalEnd,
  historyError,
  onLoadOlder,
  onRetryHistory,
}: {
  ref: React.Ref<ChannelTimelineHandle>;
  messages: ChatMessage[];
  channelName: string | undefined;
  ownerPubkey: string;
  myPubkey: string;
  canWrite: boolean;
  community: ConcordCommunity | undefined;
  channelId: string;
  dividerId: string | undefined;
  favorites: Emoji[];
  quickReactions: (string | Emoji)[];
  onReply: (r: ReplyTarget) => void;
  onJumpToMessage: (id: string) => void;
  onThread: (m: ChatMessage) => void;
  onAtBottomChange: (atBottom: boolean) => void;
  historyLoading: boolean;
  historyLocalEnd: boolean;
  historyError?: string;
  onLoadOlder?: () => void;
  onRetryHistory?: () => void;
}) {
  const byId = useMemo(() => new Map(messages.map((m) => [m.id, m])), [messages]);
  // Collapse consecutive messages from the same author (within 2 min) into one
  // avatar group — Discord/Slack style. Replies always start a fresh header.
  // Newest first: index 0 sits at the bottom of the reversed scroller.
  const rows = useMemo(
    () => groupMessages(messages).flatMap((group) => group.map((message, i) => ({
      message,
      showHeader: i === 0 || Boolean(message.replyTo),
      groupStart: i === 0 && message !== messages[0],
      divider: message.id === dividerId,
    }))).reverse(),
    [messages, dividerId],
  );
  const devMode = useDevMode();
  const scrollRef = useRef<HTMLDivElement>(null);
  const pendingFocus = useRef<string | null>(null);
  const reportedAtBottom = useRef<boolean | undefined>(undefined);
  const newestKey = useRef<string | undefined>(undefined);
  const [cache] = useState(createMessageHeightCache);
  const [width, setWidth] = useState(0);
  const getItemKey = useCallback((index: number) => rows[index].message.id, [rows]);
  const onVirtualChange = useCallback((instance: ChatVirtualizer) => {
    const atBottom = (instance.scrollOffset ?? 0) <= AT_BOTTOM;
    if (reportedAtBottom.current === atBottom) return;
    reportedAtBottom.current = atBottom;
    onAtBottomChange(atBottom);
  }, [onAtBottomChange]);
  // React Compiler is not enabled here; this mutable library instance must not
  // be compiler-memoized if it is enabled in future.
  // eslint-disable-next-line react-hooks/incompatible-library
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    getItemKey,
    estimateSize: (index) => cache.get(rows[index], width) ??
      (rows[index].message.attachments.length ? 300 : rows[index].showHeader ? 72 : 36),
    // Mount a render-ahead buffer in both directions so attachment downloads
    // and decryption start before a message reaches the viewport.
    overscan: 16,
    observeElementOffset: observeFromBottom,
    scrollToFn: scrollFromBottom,
    paddingStart: BOTTOM_GAP,
    // Room for the history status above the oldest message.
    paddingEnd: HISTORY_STATUS_HEIGHT,
    onChange: onVirtualChange,
  });
  // A row that resizes entirely below the viewport (newer than what is on
  // screen) would push the reader up; compensate for it.
  virtualizer.shouldAdjustScrollPositionOnItemSizeChange = (item, _delta, instance) =>
    item.end <= (instance.scrollOffset ?? 0);
  // Its own raw scrollTop read must use the same bottom-up coordinates.
  (virtualizer as unknown as { _readElementOffset: () => number | null })._readElementOffset = () =>
    scrollRef.current ? -scrollRef.current.scrollTop : null;

  useLayoutEffect(() => {
    const el = scrollRef.current!;
    let observedWidth = 0;
    const update = () => {
      const next = el.clientWidth;
      if (next > 0 && next !== observedWidth) {
        observedWidth = next;
        setWidth(next);
      }
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  // Width changes invalidate row reservations, not the whole scroll geometry.
  // ResizeObserver remeasures mounted rows; offscreen sizes remain estimates
  // until revisited. Clearing all measurements here would move the reader.
  useLayoutEffect(() => {
    cache.retain(new Set(messages.map((m) => m.id)));
  }, [cache, messages]);

  const focusTarget = useCallback(() => {
    if (!pendingFocus.current) return;
    const target = scrollRef.current?.querySelector<HTMLElement>(`[data-msg-id="${CSS.escape(pendingFocus.current)}"]`);
    if (target) {
      pendingFocus.current = null;
      target.focus({ preventScroll: true });
    }
  }, []);
  useImperativeHandle(ref, () => ({
    scrollToMessage(id, align = "center") {
      const index = rows.findIndex((row) => row.message.id === id);
      if (index < 0) return false;
      pendingFocus.current = id;
      // Unknown intermediate heights make smooth scrolling an unstable target.
      // Offsets run bottom-up, so the top of the viewport is the "end" edge.
      virtualizer.scrollToIndex(index, { align: align === "start" ? "end" : align, behavior: "auto" });
      focusTarget();
      return true;
    },
  }), [rows, virtualizer, focusTarget]);
  useLayoutEffect(focusTarget);

  // New messages land at index 0. At the bottom the reversed scroller already
  // shows them; scrolled up, keep what the reader sees in place.
  useLayoutEffect(() => {
    const previous = newestKey.current;
    newestKey.current = rows[0]?.message.id;
    if (!previous || previous === newestKey.current) return;
    const offset = virtualizer.scrollOffset ?? 0;
    if (offset <= AT_BOTTOM) return;
    const index = rows.findIndex((row) => row.message.id === previous);
    const item = index > 0 ? virtualizer.measurementsCache[index] : undefined;
    if (item) virtualizer.scrollToOffset(offset + item.start - BOTTOM_GAP);
  }, [rows, virtualizer]);

  const items = virtualizer.getVirtualItems();
  const oldestVisibleIndex = items.at(-1)?.index ?? 0;
  useEffect(() => {
    if (!historyLoading && !historyLocalEnd && !historyError && oldestVisibleIndex >= rows.length - 10) onLoadOlder?.();
  }, [oldestVisibleIndex, rows.length, historyLoading, historyLocalEnd, historyError, onLoadOlder, messages]);
  const total = virtualizer.getTotalSize();

  return (
    <div className="flex-1 flex flex-col min-h-0">
      <div className="flex-1 min-w-0 overflow-y-auto overflow-x-hidden [overflow-anchor:none] flex flex-col-reverse" ref={scrollRef}
        onWheel={() => virtualizer.cancelScroll()}
        onTouchStart={() => virtualizer.cancelScroll()}
        onKeyDown={(event) => {
          if (["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End"].includes(event.key)) virtualizer.cancelScroll();
        }}>
        {messages.length === 0 && !historyLoading && !historyError ? (
          <div className="flex-1 flex flex-col items-center justify-center text-base-content/60 gap-2 text-center p-10">
            <div className="flex items-center justify-center"><Hand size={48} /></div>
            <div>No messages loaded in #{channelName} yet.</div>
          </div>
        ) : (
          <div className="relative w-full shrink-0" style={{ height: total }}>
            <div role="status" className="absolute left-0 top-0 flex w-full items-center justify-center gap-2 px-4 text-xs text-base-content/60"
              style={{ height: HISTORY_STATUS_HEIGHT }}>
              {historyError ? <><span>{historyError}</span><button type="button" className="btn btn-ghost btn-xs" onClick={onRetryHistory}>Retry</button></>
                : historyLoading ? <><span className="loading loading-spinner loading-xs" /> Loading history…</>
                : historyLocalEnd ? "No older messages stored locally. Synced history appears automatically." : null}
            </div>
            {/* DOM order oldest → newest for reading and tab order; rows are placed bottom-up. */}
            {items.toReversed().map((item) => {
              const layout = rows[item.index];
              const m = layout.message;
              return (
                <div key={m.id} data-index={item.index} ref={virtualizer.measureElement}
                  className="absolute left-0 w-full focus-within:z-10"
                  style={{ bottom: item.start }}>
                  <MeasuredMessage layout={layout} width={width} cache={cache}>
                    {layout.divider && <NewMessagesDivider />}
                    <ChannelMessage
                      m={m}
                      showHeader={layout.showHeader}
                      groupStart={layout.groupStart}
                      replyPreview={m.replyTo ? previewOf(byId.get(m.replyTo.id)?.content) : undefined}
                      ownerPubkey={ownerPubkey}
                      myPubkey={myPubkey}
                      canWrite={canWrite}
                      community={community}
                      channelId={channelId}
                      favorites={favorites}
                      quickReactions={quickReactions}
                      onReply={onReply}
                      onJumpToMessage={onJumpToMessage}
                      onThread={onThread}
                      devMode={devMode}
                    />
                  </MeasuredMessage>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
});
