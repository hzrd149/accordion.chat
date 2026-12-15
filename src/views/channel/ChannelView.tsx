import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router";
import { ArrowLeft, Hash, Lock, MessageSquare, Pin, Plus, UserPlus, Users, Wrench } from "lucide-react";
import { use$, useActiveAccount } from "applesauce-react/hooks";
import { useCommunity } from "../../hooks/use-community";
import { usePreview } from "../../hooks/use-preview";
import { useChannelFeed } from "../../hooks/use-channel-feed";
import type { ChatMessage } from "../../chat/fold";
import { useMarkRead, useNewMessagesDivider } from "../../chat/useUnread";
import { useDevMode } from "../../hooks/use-dev-mode";
import { ForumPosts } from "../../components/ForumPosts";
import { DirectInviteModal } from "../../components/DirectInviteModal";
import { DEFAULT_REACTIONS, type Emoji } from "../../helpers/emoji";
import { useFavoriteEmojis } from "../../hooks/use-favorite-emojis";
import type { ChannelMetadata } from "@applesauce/concord";
import { PERM } from "@applesauce/concord";
import { channelViewMode, getSubject, hasChannelKey } from "@applesauce/concord/helpers";
import { ChannelCallButton, VoiceCallPanel } from "../../components/voice/ChannelCall";
import { ChannelTimeline, type ChannelTimelineHandle } from "./ChannelTimeline";
import { ChannelComposer } from "./ChannelComposer";
import { PrivateChannelDebugModal } from "./PrivateChannelDebugModal";
import { ThreadView } from "./ThreadView";
import { PinsPanel } from "./PinsPanel";
import type { ReplyTarget } from "./types";

const NO_CHANNELS: ChannelMetadata[] = [];

// The chat view is split into three independently-rendering pieces so a keystroke
// in the composer never re-renders the (potentially long) message list:
//   • ChannelView    — owns the message stream and shared reply target.
//   • ChannelTimeline — owns virtual scrolling and channel-local row measurements.
//   • ChannelComposer    — owns the draft text/files/sending/picker state locally.
export function ChannelView({
  cid,
  channelId,
  mobileNav,
  threadsOpen,
  membersOpen,
  pinsOpen,
  onToggleThreads,
  onToggleMembers,
  onTogglePins,
  onOpenThread,
}: {
  cid: string;
  channelId: string;
  mobileNav: React.ReactNode;
  threadsOpen: boolean;
  membersOpen: boolean;
  onToggleThreads: () => void;
  onToggleMembers: () => void;
  pinsOpen: boolean;
  onTogglePins: () => void;
  onOpenThread: (id: string) => void;
}) {
  const community = useCommunity(cid);
  const account = useActiveAccount();
  const pubkey = account?.pubkey ?? "";
  const channels = use$(community?.channelViews$) ?? NO_CHANNELS;
  const dissolved = use$(community?.dissolved$) ?? false;
  // A preview reads without joining: it never writes, marks read or starts calls.
  const previewing = Boolean(usePreview(cid));
  const feed = useChannelFeed(community, channelId);
  const messages = feed.messages;
  const channel = channels.find((c) => c.channel_id === channelId);
  const topic = channel?.topic;
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();
  const { state } = useLocation();
  const jumpTargetId = searchParams.get("msg");
  const isForum = channelViewMode(channel) === "forum";
  // A forum post (`?post=`) or an expanded chat thread (`?expand=`) fills the main area.
  const fullPageParam = isForum ? "post" : "expand";
  const postId = searchParams.get(fullPageParam);
  const post = postId ? messages.find((message) =>
    message.id === postId && !message.deleted && (!isForum || getSubject(message.raw) !== undefined)
  ) : undefined;

  function navigateToPost(id: string | null) {
    if (id === null && state?.fromForumFeed) {
      navigate(-1);
      return;
    }
    setSearchParams((previous) => {
      const next = new URLSearchParams(previous);
      next.delete("msg");
      if (id) next.set(fullPageParam, id);
      else next.delete(fullPageParam);
      return next;
    }, { replace: id === null, state: id ? { fromForumFeed: true } : null });
  }
  const [newPostOpen, setNewPostOpen] = useState(false);
  const newPostButton = useRef<HTMLButtonElement>(null);
  const closeNewPost = () => {
    setNewPostOpen(false);
    newPostButton.current?.focus();
  };
  const [viewChoice, setViewChoice] = useState<{ jumpTargetId: string | null; timeline: boolean }>();
  const showTimeline = !isForum || (viewChoice?.jumpTargetId === jumpTargetId ? viewChoice.timeline : Boolean(jumpTargetId));
  const pendingJump = useRef<string | null>(null);
  const [jumpError, setJumpError] = useState<string>();
  const { seekMessage } = feed;
  useEffect(() => {
    const id = jumpTargetId ?? postId;
    if (!id) return;
    let canceled = false;
    void seekMessage(id).then((found) => {
      if (!canceled) setJumpError(found ? undefined : "This message is not available in local history.");
    }).catch(() => {
      if (!canceled) setJumpError("Could not load this message from local history.");
    });
    return () => { canceled = true; };
  }, [jumpTargetId, postId, seekMessage]);
  const [replyTo, setReplyTo] = useState<ReplyTarget | null>(null);
  const [directInviteOpen, setDirectInviteOpen] = useState(false);
  const [privateDebugOpen, setPrivateDebugOpen] = useState(false);
  const timelineRef = useRef<ChannelTimelineHandle>(null);
  const devMode = useDevMode();
  const canCreateInvite = use$(() => community?.can$(PERM.CREATE_INVITE), [community]) ?? false;
  const canManageChannels = use$(() => community?.can$(PERM.MANAGE_CHANNELS), [community]) ?? false;
  const pinCount = use$(() => community?.getChannel(channelId)?.pins$, [community, channelId])?.length ?? 0;

  const { dividerId, captured } = useNewMessagesDivider(community, channelId, messages);
  const [atBottom, setAtBottom] = useState(true);
  useMarkRead(community, channelId, !previewing && captured && (!showTimeline || atBottom));

  // Public channels are readable by every member; a private one only if we hold
  // its key. `hasChannelKey` is the package's own check against material — the
  // same rule its ChannelView.accessible flag exposes.
  const channelAccessible =
    !channel?.private || (community ? hasChannelKey(community.material, channelId) : false);
  const canDirectInvite = Boolean(!previewing && community && channelAccessible && (channel?.private ? canManageChannels : canCreateInvite));

  // The user's NIP-30 favorite custom emojis (kind 10030 + referenced packs).
  const favorites = useFavoriteEmojis(pubkey, account?.signer);
  // Quick-react buttons: lead with the user's favorites, backfill with defaults.
  // Memoized so the reference stays stable and doesn't defeat ChannelTimeline's memo.
  const quickReactions = useMemo<(string | Emoji)[]>(
    () => [...favorites.slice(0, 3), ...DEFAULT_REACTIONS.slice(0, favorites.length >= 3 ? 2 : 3)],
    [favorites],
  );

  // Virtualized targets may not be mounted yet; resolve IDs through the list,
  // which scrolls by index and focuses the row once it mounts.
  const positionedFor = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    const timeline = timelineRef.current;
    if (!timeline || messages.length === 0) return;
    const targetId = pendingJump.current ?? jumpTargetId;
    const positionKey = targetId ?? "";
    if (!pendingJump.current && positionedFor.current === positionKey) return;
    if (targetId) {
      if (!timeline.scrollToMessage(targetId)) return;
      pendingJump.current = null;
    } else if (dividerId) {
      timeline.scrollToMessage(dividerId, "start");
    }
    positionedFor.current = jumpTargetId ?? "";
  }, [messages, dividerId, jumpTargetId, postId, showTimeline]);

  // Writing needs the channel's key as well as a live community: every channel
  // write path now throws MissingChannelKeyError for a private channel we can't
  // decrypt, so offering the composer there would only produce a failed send.
  const canWrite = !dissolved && !previewing && channelAccessible;
  const composingPost = isForum && !showTimeline && newPostOpen;

  const jumpToMessage = useCallback((id: string) => {
    if (timelineRef.current?.scrollToMessage(id)) return;
    if (!timelineRef.current) {
      setViewChoice({ jumpTargetId, timeline: true });
    }
    pendingJump.current = id;
    void seekMessage(id).then((found) => {
      setJumpError(found ? undefined : "This message is not available in local history.");
    }).catch(() => setJumpError("Could not load this message from local history."));
  }, [jumpTargetId, seekMessage]);
  const openMessageThread = useCallback((message: ChatMessage) => {
    onOpenThread(message.id);
  }, [onOpenThread]);

  return (
    <>
    <div className="flex-1 flex flex-col min-w-0 bg-base-100 relative">
      <div className="h-12 safe-topbar flex items-center px-4 gap-2 border-b border-base-300 shadow-sm shrink-0">
        {mobileNav}
        <span className="inline-flex items-center text-base-content/60">
          {channel?.private ? <Lock size={20} /> : <Hash size={20} />}
        </span>
        <span className="font-semibold text-base-content shrink-0">{channel?.name}</span>
        {topic && (
          <span className="flex-1 min-w-0 truncate text-base-content/60 text-[13px] border-l border-base-300 pl-2 ml-1 max-md:hidden" title={topic}>
            {topic}
          </span>
        )}
        <div className={topic ? "md:hidden flex-1" : "flex-1"} />
        {channel && !previewing && <ChannelCallButton cid={cid} channelId={channelId} name={channel.name} />}
        {devMode && channel?.private && (
          <button
            className="btn btn-ghost btn-sm btn-circle text-warning"
            title="Private channel debug"
            onClick={() => setPrivateDebugOpen(true)}
          >
            <Wrench size={18} />
          </button>
        )}
        {!previewing && <button
          className="btn btn-ghost btn-sm btn-circle"
          title={canDirectInvite ? "Direct invite" : "You do not have permission to invite here"}
          disabled={!canDirectInvite}
          onClick={() => setDirectInviteOpen(true)}
        >
          <UserPlus size={18} />
        </button>}
        {!postId && community && <button
          className={`btn btn-ghost btn-sm btn-circle relative ${pinsOpen ? "btn-active" : ""}`}
          title="Pinned messages"
          aria-pressed={pinsOpen}
          onClick={onTogglePins}
        >
          <Pin size={18} />
          {pinCount > 0 && <span className="badge badge-xs badge-neutral absolute -top-0.5 -right-0.5 min-w-4 px-1">{pinCount}</span>}
        </button>}
        {!postId && <button className={`btn btn-ghost btn-sm btn-circle ${threadsOpen ? "btn-active" : ""}`} title="Threads" onClick={onToggleThreads}>
          <MessageSquare size={18} />
        </button>}
        {!postId && <button className={`btn btn-ghost btn-sm btn-circle ${membersOpen ? "btn-active" : ""}`} title="Members" onClick={onToggleMembers}>
          <Users size={18} />
        </button>}
      </div>
      {directInviteOpen && community && (
        <DirectInviteModal community={community} channel={channel} onClose={() => setDirectInviteOpen(false)} />
      )}
      {privateDebugOpen && community && channel?.private && (
        <PrivateChannelDebugModal
          community={community}
          channel={channel}
          channelId={channelId}
          myPubkey={pubkey}
          canCreateInvite={canCreateInvite}
          canManageChannels={canManageChannels}
          channelAccessible={channelAccessible}
          canDirectInvite={canDirectInvite}
          canWrite={canWrite}
          onClose={() => setPrivateDebugOpen(false)}
        />
      )}
      {channel && <VoiceCallPanel cid={cid} channelId={channelId} name={channel.name} canJoin={!previewing} />}
      {jumpError && <p role="status" className="px-4 py-2 text-sm text-warning">{jumpError}</p>}
      {feed.anchored && <button type="button" className="btn btn-ghost btn-sm shrink-0" onClick={() => {
        pendingJump.current = null;
        positionedFor.current = undefined;
        setJumpError(undefined);
        setSearchParams((previous) => {
          const next = new URLSearchParams(previous);
          next.delete("msg");
          next.delete("post");
          next.delete("expand");
          return next;
        }, { replace: true });
        feed.latest?.();
      }}>Return to latest messages</button>}
      {!postId && isForum && channelAccessible && (
        <div role="group" aria-label="Channel view" className="flex flex-wrap items-center gap-2 border-b border-base-300 px-4 py-2">
          <button type="button" className={`btn text-base ${!showTimeline ? "btn-active" : "btn-ghost"}`}
            aria-pressed={!showTimeline} onClick={() => setViewChoice({ jumpTargetId, timeline: false })}>Posts</button>
          <button type="button" className={`btn text-base ${showTimeline ? "btn-active" : "btn-ghost"}`}
            aria-pressed={showTimeline} onClick={() => {
              setNewPostOpen(false);
              setViewChoice({ jumpTargetId, timeline: true });
            }}>Timeline</button>
          {canWrite && !showTimeline && (
            <button ref={newPostButton} type="button" className="btn btn-primary text-base ml-auto"
              aria-expanded={composingPost} onClick={() => setNewPostOpen(true)}>
              <Plus size={16} aria-hidden="true" /> New post
            </button>
          )}
        </div>
      )}
      {isForum && channelAccessible && (!showTimeline || postId) && (
        <ForumPosts messages={messages} onOpenThread={navigateToPost} hidden={Boolean(postId) || (composingPost && canWrite)}
          community={community} channelId={channelId} canWrite={canWrite} favorites={favorites}
          loading={feed.loading} localEnd={feed.localEnd} error={feed.error} onLoadOlder={feed.loadOlder} onRetry={feed.retry} />
      )}
      {postId ? (
        <>
          <div className="shrink-0 px-4 pt-2">
            <button type="button" className="btn btn-ghost text-base" onClick={() => navigateToPost(null)}>
              <ArrowLeft size={16} aria-hidden="true" /> {isForum ? "All posts" : "Back to channel"}
            </button>
          </div>
          {post && channelAccessible ? (
            <ThreadView key={post.id} cid={cid} channelId={channelId} root={post}
              canWrite={canWrite} favorites={favorites} fullPage />
          ) : (
            <p role="status" className="p-6 text-base-content/70">{isForum ? "This post is unavailable." : "This thread is unavailable."}</p>
          )}
        </>
      ) : (!isForum || !channelAccessible || showTimeline) && (
        <ChannelTimeline
          key={`timeline:${pubkey}:${cid}:${channelId}:${feed.anchored}`}
          ref={timelineRef}
          onAtBottomChange={setAtBottom}
          messages={messages}
          historyLoading={feed.loading}
          historyLocalEnd={feed.localEnd}
          historyError={feed.error}
          onLoadOlder={feed.loadOlder}
          onRetryHistory={feed.retry}
          channelName={channel?.name}
          ownerPubkey={community?.material.owner ?? ""}
          myPubkey={pubkey}
          canWrite={canWrite}
          community={community}
          channelId={channelId}
          dividerId={dividerId}
          favorites={favorites}
          quickReactions={quickReactions}
          onReply={setReplyTo}
          onJumpToMessage={jumpToMessage}
          onThread={openMessageThread}
        />
      )}
      {!postId && canWrite && (showTimeline || composingPost) && community?.getChannel(channelId) && (
        <ChannelComposer
          key={`composer:${pubkey}:${cid}:${channelId}`}
          channelId={channelId}
          draft={community.getChannel(channelId)!.draft()}
          channelName={channel?.name}
          channelPrivate={Boolean(channel?.private)}
          onClosePost={composingPost ? closeNewPost : undefined}
          favorites={favorites}
          community={community}
          replyTo={replyTo}
          onClearReply={() => setReplyTo(null)}
        />
      )}
    </div>
    {pinsOpen && !postId && community && (
      <PinsPanel key={channelId} community={community} channelId={channelId} canWrite={canWrite}
        onJump={jumpToMessage} onClose={onTogglePins} />
    )}
    </>
  );
}
