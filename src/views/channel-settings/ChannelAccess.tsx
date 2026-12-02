import { useState } from "react";
import type { ChannelView, Role } from "@applesauce/concord";
import { Globe, Lock } from "lucide-react";
import { map } from "rxjs";
import { use$ } from "applesauce-react/hooks";
import { useCommunity } from "../../hooks/use-community";
import { useCommunityUserSearch } from "../../hooks/use-user-search";
import { channelMemberPermissions$ } from "../../helpers/role-grant-permission";
import { channelRoleId, channelRoster } from "../../chat/channel-roles";
import { UserAvatar, UserName } from "../../components/User";
import { ConfirmModal } from "../../components/modals";
import { toastError, toastSuccess } from "../../services/toasts";
import { channelLabel } from "./shared";

const NO_ROLES: Role[] = [];
const NO_MEMBERS: ReadonlySet<string> = new Set();
const NO_GRANTS: ReadonlyMap<string, string[]> = new Map();
const NO_PERMISSIONS = { add: NO_MEMBERS, remove: NO_MEMBERS };

/**
 * Who can read a channel. Public channels ride the community key; a private
 * channel's readership is its channel-scoped role (chat/channel-roles.ts), kept in
 * step with key possession: adding delivers the current key, removing rekeys the
 * channel without them (CORD-06). Roles v2 communities can also convert a channel
 * between public and private in place.
 */
export function ChannelAccess({ cid, channel, rolesV2, canManage }: {
  cid: string; channel: ChannelView; rolesV2: boolean; canManage: boolean;
}) {
  const community = useCommunity(cid);
  const roles = use$(community?.roles$) ?? NO_ROLES;
  const members = use$(community?.members$) ?? NO_MEMBERS;
  const grants = use$(community?.grants$) ?? NO_GRANTS;
  const owner = community?.material.owner ?? "";
  const id = channel.channel_id;
  const permissions = use$(() => community && channelMemberPermissions$(community, id), [community, id]) ?? NO_PERMISSIONS;
  const { search } = useCommunityUserSearch(community);
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [removeTarget, setRemoveTarget] = useState<string | null>(null);
  const [convert, setConvert] = useState(false);
  const canRemoveTarget = use$(() => community && removeTarget
    ? channelMemberPermissions$(community, id).pipe(map((p) => p.remove.has(removeTarget)))
    : undefined, [community, id, removeTarget]) ?? false;

  const roster = channel.private ? channelRoster(id, owner, roles, members, grants) : [];
  const canAddSomeone = [...permissions.add].some((m) => !roster.includes(m));
  const results = channel.private && query.trim()
    ? search(query, { exclude: roster }).filter((r) => permissions.add.has(r.pubkey)).slice(0, 8)
    : [];

  async function addMember(member: string) {
    if (!community) return;
    setBusy(true);
    try {
      // Grant the channel-scoped role first (the observable roster), then deliver
      // the current channel key — CORD-03 "delivered on grant", no rotation.
      const rid = channelRoleId(id, roles);
      if (rid) {
        const next = new Set(grants.get(member) ?? []);
        next.add(rid);
        await community.admin.grantRoles(member, [...next]);
      }
      await community.admin.grantChannelAccess(id, member);
      setQuery("");
    } catch (e) {
      toastError(e, "Failed to add member");
    } finally {
      setBusy(false);
    }
  }

  async function removeMember(member: string) {
    if (!community) return;
    // Remove them from the roster, then rekey the channel excluding them — the
    // only removal that enforces (CORD-06). rotateChannel requires we outrank them.
    const rid = channelRoleId(id, roles);
    if (rid) {
      const next = new Set(grants.get(member) ?? []);
      next.delete(rid);
      await community.admin.grantRoles(member, [...next]);
    }
    const keep = channelRoster(id, owner, roles, members, grants).filter((m) => m !== member);
    await community.admin.rotateChannel(id, { keep, exclude: [member] });
  }

  async function togglePrivacy() {
    if (!community) return;
    await community.admin.setChannelPrivacy(id, !channel.private);
    toastSuccess(channel.private ? "Channel is now public" : "Channel is now private");
  }

  return (
    <div>
      <div className="flex items-start gap-3 p-3 rounded-box bg-base-200 mb-4">
        <span className="mt-0.5">{channel.private ? <Lock size={18} /> : <Globe size={18} />}</span>
        <div className="flex-1 text-sm">
          <div className="font-semibold">{channel.private ? "Private channel" : "Public channel"}</div>
          <div className="opacity-70 leading-relaxed">
            {channel.private
              ? "Only the people listed below can read it. Removing someone stops them from reading anything sent afterward."
              : "Everyone in the community can read it, including people who join later."}
          </div>
        </div>
        {rolesV2 && canManage && channel.accessible && (
          <button className="btn btn-sm btn-ghost bg-base-100 shrink-0" onClick={() => setConvert(true)}>
            {channel.private ? "Make public" : "Make private"}
          </button>
        )}
      </div>

      {channel.private && !channel.accessible && (
        <div className="alert alert-warning text-sm mb-4">
          You don't hold this channel's key, so you can't add people to it. Ask someone who's in it.
        </div>
      )}

      {channel.private && !channelRoleId(id, roles) && rolesV2 && (
        <p className="text-sm opacity-70 leading-relaxed mb-3">
          This community doesn't keep a public list of who holds this channel's key, so only the owner is shown.
          You can still give people access below.
        </p>
      )}
      {channel.private && <>
        <h4 className="text-xs uppercase tracking-wide opacity-70 font-semibold mb-2">
          {roster.length} member{roster.length === 1 ? "" : "s"}
        </h4>
        <div className="mb-4">
          {roster.map((m) => (
            <div key={m} className="flex items-center gap-2.5 p-2 rounded-lg hover:bg-base-200">
              <UserAvatar pubkey={m} />
              <div className="font-medium min-w-0 truncate"><UserName pubkey={m} community={community} /></div>
              {m === owner && <span className="badge badge-warning badge-sm">Owner</span>}
              {canManage && permissions.remove.has(m) && m !== owner && (
                <button className="btn btn-ghost btn-sm ml-auto" disabled={busy} onClick={() => setRemoveTarget(m)}>Remove</button>
              )}
            </div>
          ))}
        </div>
        {canManage && canAddSomeone && <>
          <input className="input input-bordered w-full" value={query} disabled={busy}
            onChange={(e) => setQuery(e.target.value)} placeholder="Add someone: search by name or npub" />
          {query.trim() && (
            <div className="mt-2 rounded-box border border-base-300 overflow-hidden">
              {results.length === 0 ? (
                <div className="p-3 text-sm opacity-70">No one else matches.</div>
              ) : results.map((r) => (
                <button key={r.pubkey} className="w-full flex items-center gap-2.5 p-2 hover:bg-base-200 text-left min-w-0" disabled={busy} onClick={() => void addMember(r.pubkey)}>
                  <UserAvatar pubkey={r.pubkey} />
                  <span className="font-medium truncate">{r.name}</span>
                  <span className="text-xs opacity-60 ml-auto truncate max-sm:hidden">{r.npub}</span>
                </button>
              ))}
            </div>
          )}
        </>}
      </>}

      {removeTarget && canManage && canRemoveTarget && (
        <ConfirmModal
          title="Remove from channel"
          danger
          confirmLabel="Remove"
          onClose={() => setRemoveTarget(null)}
          onConfirm={() => removeMember(removeTarget)}
          body={<p>
            Remove <UserName pubkey={removeTarget} community={community} /> from <strong>#{channelLabel(channel)}</strong>?
            They keep the messages they've already seen, but can't read anything sent afterward.
          </p>}
        />
      )}
      {convert && (
        <ConfirmModal
          title={channel.private ? "Make channel public" : "Make channel private"}
          danger={channel.private}
          confirmLabel={channel.private ? "Make public" : "Make private"}
          onClose={() => setConvert(false)}
          onConfirm={togglePrivacy}
          body={channel.private
            ? <p>Everyone in the community, including future members, will be able to read <strong>#{channelLabel(channel)}</strong> from now on.</p>
            : <p>Only people you add will be able to read <strong>#{channelLabel(channel)}</strong> from now on. Members who aren't added lose access to new messages.</p>}
        />
      )}
    </div>
  );
}
