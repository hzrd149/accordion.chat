import { useMemo, useState } from "react";
import type { ChannelView, ConcordCommunity } from "@applesauce/concord";
import { PERM } from "@applesauce/concord";
import { ChevronRight, Eye, KeyRound, Lock, PencilOff, Search, Volume2 } from "lucide-react";
import { useNavigate } from "react-router";
import { use$, useActiveAccount } from "applesauce-react/hooks";
import { useCommunity } from "../../hooks/use-community";
import { useChannelRoster } from "../../hooks/use-channel-roster";
import { useUnreadCounts } from "../../chat/useUnread";
import { channelRoleId, channelRoster } from "../../chat/channel-roles";
import { arrangeChannels, type CategoryDocument } from "@applesauce/concord/helpers";
import { NO_CHANNEL_VIEWS, channelLabel, isForum } from "./shared";
import { ChannelIcon } from "./ChannelIcon";

const NO_MEMBERS: ReadonlySet<string> = new Set();
const NO_CATEGORIES: readonly CategoryDocument[] = [];
const NO_GRANTS: ReadonlyMap<string, string[]> = new Map();

/**
 * The Channels page for members without Manage Channels: a friendly overview of
 * every channel — what it's for, whether you can get in, what's new — with one
 * click into the channel itself. Nothing here writes.
 */
export function ChannelDashboard({ cid }: { cid: string }) {
  const community = useCommunity(cid);
  const account = useActiveAccount();
  const pubkey = account?.pubkey ?? "";
  const channels = use$(community?.channelViews$) ?? NO_CHANNEL_VIEWS;
  const roles = use$(community?.roles$);
  const members = use$(community?.members$) ?? NO_MEMBERS;
  const grants = use$(community?.grants$) ?? NO_GRANTS;
  const categories = use$(community?.categories$) ?? NO_CATEGORIES;
  const rolesV2 = use$(community?.rolesV2$) ?? false;
  const [query, setQuery] = useState("");

  const accessibleIds = useMemo(() => channels.filter((c) => c.accessible).map((c) => c.channel_id), [channels]);
  const unread = useUnreadCounts(community, cid, accessibleIds, pubkey);

  const needle = query.trim().toLowerCase();
  const visible = needle
    ? channels.filter((c) => channelLabel(c).toLowerCase().includes(needle) || c.topic?.toLowerCase().includes(needle))
    : channels;
  const groups = arrangeChannels(visible, categories);
  const owner = community?.material.owner ?? "";
  const privateIn = channels.filter((c) => c.private && c.accessible).length;
  const unreadTotal = accessibleIds.filter((id) => (unread[id]?.count ?? 0) > 0).length;

  return (
    <>
      <h2 className="text-2xl font-bold mb-1">Channels</h2>
      <p className="text-sm opacity-70 leading-relaxed mb-5">
        Every channel in this community and what it's for. Pick one to jump in.
      </p>

      <div className="grid grid-cols-3 gap-2 mb-5 max-sm:grid-cols-1">
        <Stat label="You can open" value={accessibleIds.length} />
        <Stat label="With new messages" value={unreadTotal} />
        <Stat label="Private channels you're in" value={privateIn} />
      </div>

      {channels.length > 6 && (
        <label className="input input-bordered w-full mb-4 flex items-center gap-2">
          <Search size={16} className="opacity-60" />
          <input className="grow" placeholder="Find a channel" value={query} onChange={(e) => setQuery(e.target.value)} />
        </label>
      )}

      {channels.length === 0 && (
        <p className="text-sm opacity-70 leading-relaxed">This community doesn't have any channels yet.</p>
      )}
      {channels.length > 0 && visible.length === 0 && (
        <p className="text-sm opacity-70 leading-relaxed">No channels match “{query.trim()}”.</p>
      )}

      {groups.map((group) => (
        <section key={group.category?.id ?? "uncategorized"} className="mb-6">
          {(group.category || groups.length > 1) && (
            <h3 className="text-[11px] uppercase tracking-wide opacity-60 font-semibold mb-2 px-1">
              {group.category?.name || "Channels"}
            </h3>
          )}
          <div className="flex flex-col gap-1.5">
            {group.channels.map((ch) => (
              <DashboardRow
                key={ch.channel_id}
                cid={cid}
                community={community}
                channel={ch}
                unread={unread[ch.channel_id]?.count ?? 0}
                mention={unread[ch.channel_id]?.mention ?? false}
                memberCount={ch.private && roles && channelRoleId(ch.channel_id, roles) ? channelRoster(ch.channel_id, owner, roles, members, grants).length : undefined}
                rolesV2={rolesV2}
              />
            ))}
          </div>
        </section>
      ))}
    </>
  );
}

function Stat({ label, value }: { label: string; value: number }) {
  return (
    <div className="rounded-box bg-base-200 px-4 py-3">
      <div className="text-2xl font-bold leading-none">{value}</div>
      <div className="text-xs opacity-70 mt-1">{label}</div>
    </div>
  );
}

function DashboardRow({ cid, community, channel, unread, mention, memberCount, rolesV2 }: {
  cid: string;
  community: ConcordCommunity | undefined;
  channel: ChannelView;
  unread: number;
  mention: boolean;
  memberCount?: number;
  rolesV2: boolean;
}) {
  const navigate = useNavigate();
  // Overwrites only exist after Roles v2.
  const permissions = use$(
    () => (rolesV2 && channel.accessible ? community?.channelPermissions$(channel.channel_id) : undefined),
    [community, rolesV2, channel.accessible, channel.channel_id],
  );
  const topic = channel.topic;
  const readOnly = permissions !== undefined && (permissions & PERM.SEND_MESSAGES) === 0n;
  const open = () => navigate(`/c/${cid}/${channel.channel_id}`);

  const body = (
    <>
      <span className={`inline-flex items-center justify-center w-9 h-9 rounded-lg shrink-0 ${channel.accessible ? "bg-base-300" : "bg-base-300/50 opacity-60"}`}>
        <ChannelIcon channel={channel} size={18} />
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5 flex-wrap">
          <span className={`font-semibold truncate ${unread ? "" : "opacity-90"}`}>{channelLabel(channel)}</span>
          {isForum(channel) && <span className="badge badge-ghost badge-sm">Forum</span>}
          {channel.private && <span className="badge badge-ghost badge-sm gap-1"><Lock size={10} />Private</span>}
          {readOnly && <span className="badge badge-ghost badge-sm gap-1" title="You can read this channel but not post"><PencilOff size={10} />Read-only</span>}
        </div>
        <div className="text-sm opacity-70 truncate">
          {topic ?? (channel.accessible
            ? isForum(channel) ? "Titled posts with replies" : "No topic set"
            : "Only invited members can read this channel")}
        </div>
        <div className="flex items-center gap-3 text-xs opacity-60 mt-0.5 flex-wrap">
          {memberCount !== undefined && <span className="inline-flex items-center gap-1"><Eye size={11} />{memberCount} member{memberCount === 1 ? "" : "s"}</span>}
          {channel.accessible && community && <CallCount cid={cid} channelId={channel.channel_id} />}
          {!channel.accessible && <span className="inline-flex items-center gap-1"><KeyRound size={11} />Ask a moderator to add you</span>}
        </div>
      </div>
      {unread > 0 && (
        <span className={`shrink-0 min-w-6 h-6 px-1.5 rounded-full text-xs font-bold flex items-center justify-center ${mention ? "bg-error text-error-content" : "bg-base-content/20"}`}
          title={`${unread} unread message${unread === 1 ? "" : "s"}${mention ? ", mentions you" : ""}`}>
          {unread > 99 ? "99+" : unread}
        </span>
      )}
      {channel.accessible && <ChevronRight size={18} className="shrink-0 opacity-40" />}
    </>
  );

  return channel.accessible ? (
    <button className="flex items-center gap-3 p-3 rounded-box bg-base-200/60 hover:bg-base-200 text-left w-full" onClick={open}>
      {body}
    </button>
  ) : (
    <div className="flex items-center gap-3 p-3 rounded-box border border-dashed border-base-300">{body}</div>
  );
}

/** Live call head-count, only for channels we can derive the room for. */
function CallCount({ cid, channelId }: { cid: string; channelId: string }) {
  const { fold } = useChannelRoster(cid, channelId);
  if (fold.present.length === 0) return null;
  return (
    <span className="inline-flex items-center gap-1 text-success">
      <Volume2 size={11} />{fold.present.length} in call
    </span>
  );
}
