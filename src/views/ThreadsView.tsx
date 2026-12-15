import { useMemo } from "react";
import { map } from "rxjs";
import { Hash, MessagesSquare } from "lucide-react";
import { use$, useActiveAccount } from "applesauce-react/hooks";
import type { ConcordCommunity } from "@applesauce/concord";
import { getSubject, displaySubject } from "@applesauce/concord/helpers";
import { useCommunity } from "../hooks/use-community";
import { useReadState } from "../hooks/use-read-state";
import { getThreadLastRead } from "../services/read-state";
import { channelProjection } from "../chat/projection";
import { threadHasNew, useParticipatedThreads, type ThreadActivity } from "../chat/threads";
import { MessageContent } from "../components/MessageContent";
import { UserAvatar, UserName } from "../components/User";
import { colorFor, formatTime } from "../helpers/util";

const NO_CHANNELS: never[] = [];

/** The root message of one listed thread, from the channel's shared projection. */
function ThreadRow({ community, thread, channelName, hasNew, onOpen }: {
  community: ConcordCommunity;
  thread: ThreadActivity;
  channelName: string;
  hasNew: boolean;
  onOpen: () => void;
}) {
  const root = use$(
    () => channelProjection(community, thread.channelId).pipe(map((view) => view.messages.find((m) => m.id === thread.rootId))),
    [community, thread.channelId, thread.rootId],
  );
  if (!root || root.deleted) return null;
  const subject = getSubject(root.raw);
  return (
    <button
      className={`flex flex-col gap-1 px-4 py-2.5 w-full text-left rounded-lg hover:bg-base-200 max-sm:px-2 ${hasNew ? "bg-primary/5" : ""}`}
      onClick={onOpen}
      data-thread-row
    >
      <span className="inline-flex items-center gap-1 text-[11px] text-base-content/60">
        <Hash size={11} />{channelName}
        {hasNew && <span className="ml-1 size-1.5 rounded-full bg-primary" aria-label="New replies" />}
      </span>
      <span className="flex gap-3 min-w-0">
        <UserAvatar pubkey={root.author} className="w-8 h-8 mt-0.5 shrink-0" />
        <span className="min-w-0 flex-1">
          <span className="flex items-baseline gap-2">
            <span className="font-semibold truncate" style={{ color: colorFor(root.author) }}>
              <UserName pubkey={root.author} community={community} />
            </span>
            <span className="text-[11px] text-base-content/60 shrink-0">{formatTime(root.ms)}</span>
          </span>
          {subject !== undefined && <span className="block font-semibold">{displaySubject(subject).trim() || "Untitled post"}</span>}
          <span className="block text-base-content/90 break-words line-clamp-3">
            <MessageContent community={community} channelId={thread.channelId} text={root.edited ?? root.content}
              attachments={[]} emojiTags={root.emojiTags} mentionSource={root.raw} collapse={false} embeds={false} />
          </span>
        </span>
      </span>
      <span className={`pl-11 text-xs ${hasNew ? "text-primary font-medium" : "text-base-content/60"}`}>
        {thread.replyCount === 1 ? "1 reply" : `${thread.replyCount} replies`}
        {thread.replyCount > 0 && <> · last {formatTime(thread.lastMs)}</>}
      </span>
    </button>
  );
}

/**
 * The community-wide Threads view: threads you started or replied in, newest activity
 * first, with a dot on those with replies you haven't seen. Not Mentions.
 */
export function ThreadsView({ cid, mobileNav, onOpenThread }: {
  cid: string;
  mobileNav: React.ReactNode;
  onOpenThread: (thread: ThreadActivity) => void;
}) {
  const community = useCommunity(cid);
  const account = useActiveAccount();
  const pubkey = account?.pubkey ?? "";
  const metadata = use$(community?.metadata$);
  const channels = use$(community?.channelViews$) ?? NO_CHANNELS;
  const readState = useReadState(pubkey);
  const readable = useMemo(() => channels.filter((c) => c.accessible).map((c) => c.channel_id), [channels]);
  const threads = useParticipatedThreads(community, readable, pubkey);
  const channelName = (id: string) => channels.find((c) => c.channel_id === id)?.name ?? "unknown";

  return (
    <div className="flex-1 flex flex-col min-w-0 bg-base-100 relative">
      <div className="h-12 safe-topbar flex items-center px-4 gap-2 border-b border-base-300 shadow-sm shrink-0">
        {mobileNav}
        <span className="inline-flex items-center text-base-content/60"><MessagesSquare size={20} /></span>
        <span className="font-semibold text-base-content">Threads</span>
        <span className="text-base-content/60 text-[13px] border-l border-base-300 pl-2 ml-1 max-md:hidden">
          {metadata?.name ?? community?.material.name}
        </span>
      </div>
      <div className="flex-1 overflow-y-auto">
        {!community || threads.length === 0 ? (
          <div className="flex flex-col items-center justify-center h-full text-base-content/60 gap-2 text-center p-10">
            <div className="flex items-center justify-center"><MessagesSquare size={48} /></div>
            <div>No threads yet. Threads you start or reply in will show up here.</div>
          </div>
        ) : (
          <div className="max-w-[min(860px,calc(100%-24px))] mx-auto py-4">
            {threads.map((thread) => (
              <ThreadRow key={thread.rootId} community={community} thread={thread}
                channelName={channelName(thread.channelId)}
                hasNew={threadHasNew(thread, pubkey, getThreadLastRead(readState, cid, thread.rootId))}
                onOpen={() => onOpenThread(thread)} />
            ))}
            <p className="text-xs text-base-content/50 text-center px-4 pt-4">
              Showing threads from each channel's recent history.
            </p>
          </div>
        )}
      </div>
    </div>
  );
}
