import { useEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";
import { distinctUntilChanged, map } from "rxjs";
import { Ban, Check, ChevronRight, Clock, Copy, Crown, Lock, Search, Shield, UserMinus, Users, X } from "lucide-react";
import { nip19 } from "nostr-tools";
import { use$, useActiveAccount } from "applesauce-react/hooks";
import { BanMembersError, PERM } from "@applesauce/concord";
import type { ConcordCommunity, Role } from "@applesauce/concord";
import { useCommunity } from "../hooks/use-community";
import { useCommunityUserSearch } from "../hooks/use-user-search";
import { userIndexFor } from "../services/user-search";
import { UserAvatar, UserName } from "../components/User";
import { ConfirmModal, Modal } from "../components/modals";
import { canChangeMemberRole$ } from "../helpers/role-grant-permission";
import { compareRoles, isCommunityRole, roleColor } from "../helpers/roles";
import { parsePubkey } from "../helpers/user-search";
import { shortNpub } from "../helpers/util";
import { channelRoster } from "../chat/channel-roles";
import { communityNicknames$ } from "../helpers/nicknames";
import { toast, toastError, toastSuccess } from "../services/toasts";
import { unrekeyedWarning } from "../helpers/refounding";

// Stable empties so a slice's pre-fold value isn't a fresh identity each render.
const NO_ROLES: Role[] = [];
const NO_MEMBERS: ReadonlySet<string> = new Set();
const NO_GRANTS: ReadonlyMap<string, string[]> = new Map();
const NO_TIMEOUTS: ReadonlyMap<string, { until: number; from: number }> = new Map();
const NO_NICKNAMES: ReadonlyMap<string, string> = new Map();

type Filter = "all" | "staff" | "timedout" | "banned";

const TIMEOUT_PRESETS: { label: string; seconds: number }[] = [
  { label: "60 seconds", seconds: 60 },
  { label: "5 minutes", seconds: 5 * 60 },
  { label: "10 minutes", seconds: 10 * 60 },
  { label: "1 hour", seconds: 60 * 60 },
  { label: "1 day", seconds: 24 * 60 * 60 },
  { label: "1 week", seconds: 7 * 24 * 60 * 60 },
];

/** Unix seconds, re-rendered every 30s so timeout badges lapse on their own. */
function useNowSeconds(): number {
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    const id = setInterval(() => setNow(Math.floor(Date.now() / 1000)), 30_000);
    return () => clearInterval(id);
  }, []);
  return now;
}

function formatRemaining(seconds: number): string {
  if (seconds < 60) return "<1m";
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  if (d) return h ? `${d}d ${h}h` : `${d}d`;
  if (h) return m ? `${h}h ${m}m` : `${h}h`;
  return `${m}m`;
}

/** Current-epoch timeouts (member → bounds), sliced from state so only changes re-render. */
function useTimeouts(community: ConcordCommunity | undefined) {
  return use$(() => community?.state$.pipe(map((s) => s.timeouts ?? NO_TIMEOUTS), distinctUntilChanged()), [community]) ?? NO_TIMEOUTS;
}

/** Effective community nicknames (member → name), as every other view shows them. */
function useNicknames(community: ConcordCommunity | undefined) {
  return use$(() => (community ? communityNicknames$(community) : undefined), [community]) ?? NO_NICKNAMES;
}

function activeTimeout(timeouts: ReadonlyMap<string, { until: number; from: number }>, member: string, now: number) {
  const t = timeouts.get(member);
  return t && t.from <= now && t.until > now ? t.until : undefined;
}

/** A member's community roles (channel-scoped access roles excluded), highest first. */
function memberRoles(member: string, grants: ReadonlyMap<string, string[]>, rolesById: Map<string, Role>): Role[] {
  return (grants.get(member) ?? [])
    .map((id) => rolesById.get(id))
    .filter((r): r is Role => !!r && isCommunityRole(r))
    .sort(compareRoles);
}

function RoleChip({ role }: { role: Role }) {
  return (
    <span className="badge badge-sm gap-1.5 border-base-300 bg-base-200 max-w-36">
      <span className="w-2 h-2 rounded-full shrink-0 bg-base-content/40" style={{ background: roleColor(role.color) }} />
      <span className="truncate">{role.name}</span>
    </span>
  );
}

function StatTile({ label, value, icon, active, tone, onClick }: {
  label: string; value: number; icon: ReactNode; active: boolean; tone?: "warning" | "error"; onClick: () => void;
}) {
  const toneText = tone === "error" ? "text-error" : tone === "warning" ? "text-warning" : "text-primary";
  return (
    <button
      className={`flex items-center gap-3 rounded-box border p-3 text-left transition-colors ${active ? "border-primary bg-primary/5" : "border-base-300 hover:bg-base-200"}`}
      onClick={onClick}
      aria-pressed={active}
    >
      <span className={`flex items-center justify-center w-9 h-9 rounded-lg bg-base-200 shrink-0 ${toneText}`}>{icon}</span>
      <span className="min-w-0">
        <span className="block text-xl font-bold leading-tight">{value}</span>
        <span className="block text-xs opacity-70 truncate">{label}</span>
      </span>
    </button>
  );
}

/** The community roster: an overview of who's here and their standing, with per-member management. */
export function MembersPage({ cid }: { cid: string }) {
  const community = useCommunity(cid);
  const account = useActiveAccount();
  const members = use$(community?.members$) ?? NO_MEMBERS;
  const roles = use$(community?.roles$) ?? NO_ROLES;
  const grants = use$(community?.grants$) ?? NO_GRANTS;
  const banlist = use$(community?.banlist$) ?? NO_MEMBERS;
  const timeouts = useTimeouts(community);
  const nicknames = useNicknames(community);
  const now = useNowSeconds();
  const { search, version } = useCommunityUserSearch(community);
  const owner = community?.material.owner;

  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [roleFilter, setRoleFilter] = useState("");
  const [selected, setSelected] = useState<string | null>(null);

  const rolesById = useMemo(() => new Map(roles.map((r) => [r.role_id, r])), [roles]);
  const communityRoles = useMemo(() => roles.filter(isCommunityRole).sort(compareRoles), [roles]);
  const names = useMemo(
    () => new Map((community ? userIndexFor(community).list() : []).map((e) => [e.pubkey, e])),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [community, version],
  );

  const all = [...members];
  const staff = all.filter((m) => m === owner || memberRoles(m, grants, rolesById).length > 0);
  const timedOut = all.filter((m) => activeTimeout(timeouts, m, now) !== undefined);

  const pool = filter === "banned" ? [...banlist] : filter === "staff" ? staff : filter === "timedout" ? timedOut : all;

  const q = query.trim().toLowerCase();
  const matches = ((): Set<string> | undefined => {
    if (!q) return undefined;
    const hits = new Set(search(q, { limit: members.size + 1 }).map((e) => e.pubkey));
    const exact = parsePubkey(q);
    if (exact) hits.add(exact);
    for (const [m, nick] of nicknames) if (nick.toLowerCase().includes(q)) hits.add(m);
    for (const m of banlist) if (m.startsWith(q) || names.get(m)?.name.toLowerCase().includes(q)) hits.add(m);
    return hits;
  })();

  const nameOf = (m: string) => nicknames.get(m) ?? names.get(m)?.name ?? shortNpub(m);
  const topRole = (m: string) => memberRoles(m, grants, rolesById)[0];
  const rows = pool
    .filter((m) => !matches || matches.has(m))
    .filter((m) => !roleFilter || (grants.get(m) ?? []).includes(roleFilter))
    .sort((a, b) => {
      if (a === owner) return -1;
      if (b === owner) return 1;
      const ra = topRole(a), rb = topRole(b);
      if (ra && rb && ra !== rb) return compareRoles(ra, rb);
      if (ra && !rb) return -1;
      if (rb && !ra) return 1;
      return nameOf(a).localeCompare(nameOf(b));
    });

  const toggleFilter = (f: Filter) => setFilter((cur) => (cur === f ? "all" : f));

  return (
    <>
      <h2 className="text-2xl font-bold mb-1">Members</h2>
      <p className="text-sm opacity-70 leading-relaxed mb-5">See who's in the community and their standing. Select a member to manage their roles or moderate them.</p>

      <div className="grid grid-cols-4 gap-2.5 mb-5 max-md:grid-cols-2">
        <StatTile label="Members" value={members.size} icon={<Users size={18} />} active={filter === "all"} onClick={() => setFilter("all")} />
        <StatTile label="With roles" value={staff.length} icon={<Shield size={18} />} active={filter === "staff"} onClick={() => toggleFilter("staff")} />
        <StatTile label="Timed out" value={timedOut.length} icon={<Clock size={18} />} tone="warning" active={filter === "timedout"} onClick={() => toggleFilter("timedout")} />
        <StatTile label="Banned" value={banlist.size} icon={<Ban size={18} />} tone="error" active={filter === "banned"} onClick={() => toggleFilter("banned")} />
      </div>

      <div className="flex gap-2 mb-3 max-sm:flex-col">
        <label className="input input-bordered flex-1 flex items-center gap-2">
          <Search size={16} className="opacity-60" />
          <input className="grow" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search by name, nickname or npub" />
          {query && <button className="btn btn-ghost btn-xs btn-circle" onClick={() => setQuery("")} aria-label="Clear search"><X size={14} /></button>}
        </label>
        {communityRoles.length > 0 && (
          <select className="select select-bordered sm:w-48" value={roleFilter} onChange={(e) => setRoleFilter(e.target.value)} aria-label="Filter by role">
            <option value="">All roles</option>
            {communityRoles.map((r) => <option key={r.role_id} value={r.role_id}>{r.name}</option>)}
          </select>
        )}
      </div>

      <div className="text-xs uppercase tracking-wide font-semibold opacity-60 mb-2">
        {filter === "banned" ? "Banned" : filter === "staff" ? "With roles" : filter === "timedout" ? "Timed out" : "All members"} — {rows.length}
      </div>
      <div className="rounded-box border border-base-300 divide-y divide-base-300 overflow-hidden">
        {rows.map((m) => {
          const held = memberRoles(m, grants, rolesById);
          const until = activeTimeout(timeouts, m, now);
          const nick = nicknames.get(m);
          return (
            <button key={m} className="w-full flex items-center gap-3 px-3 py-2.5 text-left hover:bg-base-200 min-w-0" onClick={() => setSelected(m)}>
              <UserAvatar pubkey={m} className="w-10 h-10" />
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-1.5 min-w-0">
                  <span className="font-medium truncate" style={{ color: roleColor(held[0]?.color) }}>
                    {nick ?? <UserName pubkey={m} />}
                  </span>
                  {m === owner && <Crown size={14} className="text-warning shrink-0" aria-label="Owner" />}
                  {m === account?.pubkey && <span className="badge badge-ghost badge-xs shrink-0">You</span>}
                </span>
                <span className="block text-xs opacity-60 truncate">
                  {nick && <><UserName pubkey={m} /> · </>}
                  {shortNpub(m)}
                </span>
              </span>
              <span className="flex items-center gap-1.5 flex-wrap justify-end max-sm:hidden max-w-[45%]">
                {held.slice(0, 2).map((r) => <RoleChip key={r.role_id} role={r} />)}
                {held.length > 2 && <span className="badge badge-sm badge-ghost">+{held.length - 2}</span>}
              </span>
              {until !== undefined && (
                <span className="badge badge-sm badge-warning gap-1 shrink-0"><Clock size={11} />{formatRemaining(until - now)}</span>
              )}
              {banlist.has(m) && <span className="badge badge-sm badge-error shrink-0">Banned</span>}
              <ChevronRight size={16} className="opacity-40 shrink-0" />
            </button>
          );
        })}
        {rows.length === 0 && (
          <div className="p-8 text-center text-sm opacity-70">
            {q || roleFilter ? "No members match your search." : filter === "banned" ? "Nobody is banned." : filter === "timedout" ? "Nobody is timed out." : "No members yet."}
          </div>
        )}
      </div>
      {filter === "banned" && banlist.size > 0 && (
        <p className="text-xs opacity-60 leading-relaxed mt-3">
          Banned members can't rejoin. Unbanning doesn't add them back: send them a new invite to let them in again.
        </p>
      )}

      {selected && <MemberDetail cid={cid} member={selected} onClose={() => setSelected(null)} />}
    </>
  );
}

// ---- Member detail -------------------------------------------------------

/**
 * One member's profile and management. Authority to act on *this* member is
 * asked via `canModerate$`, which folds in both halves of the CORD-04 rule —
 * hold the bit AND strictly outrank the target — and that you never outrank
 * yourself, so the owner and your own entry are protected without extra guards.
 */
export function MemberDetail({ cid, member, onClose }: { cid: string; member: string; onClose: () => void }) {
  const community = useCommunity(cid);
  const account = useActiveAccount();
  const members = use$(community?.members$) ?? NO_MEMBERS;
  const roles = use$(community?.roles$) ?? NO_ROLES;
  const grants = use$(community?.grants$) ?? NO_GRANTS;
  const banlist = use$(community?.banlist$) ?? NO_MEMBERS;
  const channels = use$(community?.channelViews$);
  const dissolved = use$(community?.dissolved$) ?? false;
  const timeouts = useTimeouts(community);
  const nicknames = useNicknames(community);
  const now = useNowSeconds();
  const { version } = useCommunityUserSearch(community);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const entry = useMemo(() => community ? userIndexFor(community).list().find((e) => e.pubkey === member) : undefined, [community, member, version]);

  const canKick = use$(() => community?.canModerate$(member, PERM.KICK), [community, member]) ?? false;
  const canBan = use$(() => community?.canModerate$(member, PERM.BAN), [community, member]) ?? false;
  const canGrantRoles = use$(() => community?.canModerate$(member, PERM.MANAGE_ROLES), [community, member]) ?? false;
  const canTimeout = use$(() => community?.canModerate$(member, PERM.MODERATE_MEMBERS), [community, member]) ?? false;
  const canNickOther = use$(() => community?.canModerate$(member, PERM.MANAGE_NICKNAMES), [community, member]) ?? false;
  const canNickSelf = use$(() => community?.can$(PERM.CHANGE_NICKNAME), [community]) ?? false;

  const [confirm, setConfirm] = useState<"kick" | "ban" | null>(null);
  const [nickDraft, setNickDraft] = useState<string | null>(null);
  const [timeoutSeconds, setTimeoutSeconds] = useState(TIMEOUT_PRESETS[2].seconds);
  const [busy, setBusy] = useState(false);

  const owner = community?.material.owner ?? "";
  const isOwner = member === owner;
  const isSelf = member === account?.pubkey;
  const banned = banlist.has(member);
  const inCommunity = members.has(member);
  const held = grants.get(member) ?? [];
  const communityRoles = roles.filter(isCommunityRole).sort(compareRoles);
  const until = activeTimeout(timeouts, member, now);
  const nickname = nicknames.get(member);
  const canNick = !dissolved && inCommunity && (isSelf ? canNickSelf : canNickOther);
  const canKickNow = !dissolved && inCommunity && canKick && canGrantRoles;
  const canBanNow = !dissolved && canBan && (banned || held.length === 0 || canGrantRoles);
  const canTimeoutNow = !dissolved && inCommunity && canTimeout;
  const privateChannels = (channels ?? []).filter((c) => c.private && channelRoster(c.channel_id, owner, roles, members, grants).includes(member));
  const npub = useMemo(() => { try { return nip19.npubEncode(member); } catch { return member; } }, [member]);

  async function run(action: () => Promise<unknown> | undefined, success?: string) {
    setBusy(true);
    try {
      await action();
      if (success) toastSuccess(success);
    } catch (e) {
      toastError(e, "Action failed");
    } finally {
      setBusy(false);
    }
  }

  async function doBan() {
    if (!community) return;
    // Ban, strip roles, then one Refounding that severs the member's keys and
    // retires older invite links (CORD-04 §6, CORD-06 §3). Rotation authority is
    // checked before anything publishes; banning again after a failed Refounding
    // leaves the ban unchanged and retries it.
    try {
      const { refounding } = await community.admin.banMembers([member], { refound: true });
      const warning = unrekeyedWarning(refounding);
      if (warning) toast(warning, "warning");
    } catch (e) {
      if (e instanceof BanMembersError || !community.state$.value.banlist.has(member)) throw e;
      // The refounding needs a strict majority of protocol relays to ack. The soft
      // ban has landed, so say what did and didn't happen.
      console.warn("Refounding after ban failed", e);
      throw new Error(
        "They're banned, but we couldn't finish removing their access because not enough " +
          "servers responded. Until this succeeds they can still read new messages. " +
          "Check your connection and press Ban again to retry.",
        { cause: e },
      );
    }
  }

  if (confirm === "kick") {
    return (
      <ConfirmModal
        title="Kick member"
        danger
        confirmLabel="Kick"
        onClose={() => setConfirm(null)}
        onConfirm={async () => {
          await community?.admin.kick(member);
          onClose();
        }}
        body={<p><UserName pubkey={member} community={community} /> will be removed from the community and lose their roles. They can rejoin with a new invite.</p>}
      />
    );
  }
  if (confirm === "ban") {
    return (
      <ConfirmModal
        title="Ban member"
        danger
        confirmLabel="Ban"
        onClose={() => setConfirm(null)}
        onConfirm={async () => {
          await doBan();
          onClose();
        }}
        body={
          <>
            <p>
              <UserName pubkey={member} community={community} /> will be removed from the community, lose their roles, and be
              blocked from rejoining. They lose access to every channel and call from now on.
            </p>
            <p className="text-sm opacity-70 leading-relaxed">
              Everyone else's access is renewed automatically, so other members may see a brief re-sync.
            </p>
          </>
        }
      />
    );
  }

  const hasModeration = canTimeoutNow || canKickNow || canBanNow;

  return (
    <Modal onClose={onClose} className="max-w-lg p-0">
      <div className="p-5 pb-4 flex items-start gap-4 border-b border-base-300">
        <UserAvatar pubkey={member} className="w-16 h-16 text-base" />
        <div className="min-w-0 flex-1">
          <div className="text-lg font-bold truncate">{nickname ?? <UserName pubkey={member} />}</div>
          {nickname && <div className="text-sm opacity-70 truncate"><UserName pubkey={member} /></div>}
          {entry?.nip05 && <div className="text-sm opacity-70 truncate">{entry.nip05}</div>}
          <button
            className="flex items-center gap-1.5 text-xs font-mono opacity-60 hover:opacity-100 mt-0.5 max-w-full"
            onClick={() => void navigator.clipboard.writeText(npub).then(() => toastSuccess("npub copied"), (e: unknown) => toastError(e, "Copy failed"))}
            title="Copy npub"
          >
            <span className="truncate">{shortNpub(member)}</span>
            <Copy size={12} className="shrink-0" />
          </button>
          <div className="flex flex-wrap gap-1.5 mt-2">
            {isOwner && <span className="badge badge-warning badge-sm gap-1"><Crown size={11} />Owner</span>}
            {isSelf && <span className="badge badge-ghost badge-sm">You</span>}
            {banned && <span className="badge badge-error badge-sm">Banned</span>}
            {!banned && !inCommunity && <span className="badge badge-ghost badge-sm">Not a member</span>}
            {until !== undefined && (
              <span className="badge badge-warning badge-sm gap-1"><Clock size={11} />Timed out · {formatRemaining(until - now)} left</span>
            )}
          </div>
        </div>
        <button className="btn btn-ghost btn-sm btn-circle" onClick={onClose} aria-label="Close"><X size={18} /></button>
      </div>

      <div className="p-5 space-y-6 max-h-[60vh] overflow-y-auto">
        {inCommunity && (
          <section>
            <h3 className="text-xs uppercase tracking-wide opacity-70 font-semibold mb-2">Roles</h3>
            {communityRoles.length === 0 ? (
              <p className="text-sm opacity-70">This community has no roles yet.</p>
            ) : isOwner ? (
              <p className="text-sm opacity-70">The owner holds every permission; roles don't apply.</p>
            ) : (
              <div className="flex flex-wrap gap-1.5">
                {communityRoles.map((r) => (
                  <RoleToggle key={r.role_id} community={community} member={member} role={r} on={held.includes(r.role_id)}
                    busy={busy || dissolved}
                    onToggle={() => run(async () => {
                      const next = new Set(held);
                      if (next.has(r.role_id)) next.delete(r.role_id);
                      else next.add(r.role_id);
                      await community?.admin.grantRoles(member, [...next]);
                    })} />
                ))}
              </div>
            )}
          </section>
        )}

        {privateChannels.length > 0 && (
          <section>
            <h3 className="text-xs uppercase tracking-wide opacity-70 font-semibold mb-2">Private channels</h3>
            <div className="flex flex-wrap gap-1.5">
              {privateChannels.map((c) => (
                <span key={c.channel_id} className="badge badge-sm badge-ghost gap-1"><Lock size={11} />{c.name}</span>
              ))}
            </div>
          </section>
        )}

        {canNick && (
          <section>
            <h3 className="text-xs uppercase tracking-wide opacity-70 font-semibold mb-2">Nickname</h3>
            <div className="flex gap-2">
              <input className="input input-bordered input-sm flex-1" value={nickDraft ?? nickname ?? ""} maxLength={32}
                onChange={(e) => setNickDraft(e.target.value)} placeholder="Community-specific display name" />
              <button className="btn btn-sm btn-primary" disabled={busy || nickDraft === null || nickDraft.trim() === (nickname ?? "")}
                onClick={() => run(async () => {
                  await community?.setNickname((nickDraft ?? "").trim(), isSelf ? undefined : member);
                  setNickDraft(null);
                }, "Nickname updated")}>
                Save
              </button>
              {nickname && (
                <button className="btn btn-sm btn-ghost" disabled={busy}
                  onClick={() => run(async () => {
                    await community?.setNickname("", isSelf ? undefined : member);
                    setNickDraft(null);
                  }, "Nickname cleared")}>
                  Clear
                </button>
              )}
            </div>
          </section>
        )}

        {hasModeration && (
          <section>
            <h3 className="text-xs uppercase tracking-wide opacity-70 font-semibold mb-2">Moderation</h3>
            <div className="rounded-box border border-base-300 divide-y divide-base-300">
              {canTimeoutNow && (
                <div className="p-3 flex items-center gap-3 flex-wrap">
                  <div className="flex-1 min-w-40">
                    <div className="font-medium text-sm">Time out</div>
                    <div className="text-xs opacity-70">
                      {until !== undefined ? `Until ${new Date(until * 1000).toLocaleString()}` : "Temporarily hide their new messages."}
                    </div>
                  </div>
                  {until !== undefined ? (
                    <button className="btn btn-sm" disabled={busy} onClick={() => run(() => community?.timeoutMember(member, 0), "Timeout removed")}>
                      Remove timeout
                    </button>
                  ) : (
                    <div className="flex gap-2">
                      <select className="select select-bordered select-sm" value={timeoutSeconds} onChange={(e) => setTimeoutSeconds(Number(e.target.value))} aria-label="Timeout duration">
                        {TIMEOUT_PRESETS.map((p) => <option key={p.seconds} value={p.seconds}>{p.label}</option>)}
                      </select>
                      <button className="btn btn-sm btn-warning" disabled={busy}
                        onClick={() => run(() => community?.timeoutMember(member, Math.floor(Date.now() / 1000) + timeoutSeconds), "Member timed out")}>
                        Time out
                      </button>
                    </div>
                  )}
                </div>
              )}
              {canKickNow && (
                <div className="p-3 flex items-center gap-3">
                  <div className="flex-1">
                    <div className="font-medium text-sm">Kick</div>
                    <div className="text-xs opacity-70">Remove them now; they can rejoin with an invite.</div>
                  </div>
                  <button className="btn btn-sm btn-outline gap-1.5" disabled={busy} onClick={() => setConfirm("kick")}>
                    <UserMinus size={14} />Kick
                  </button>
                </div>
              )}
              {canBanNow && (
                <div className="p-3 flex items-center gap-3">
                  <div className="flex-1">
                    <div className="font-medium text-sm">{banned ? "Unban" : "Ban"}</div>
                    <div className="text-xs opacity-70">
                      {banned ? "Allow them to rejoin. They'll need a new invite." : "Remove them and block them from rejoining."}
                    </div>
                  </div>
                  {banned ? (
                    <button className="btn btn-sm" disabled={busy} onClick={() => run(() => community?.admin.unban(member), "Member unbanned")}>
                      Unban
                    </button>
                  ) : (
                    <button className="btn btn-sm btn-error gap-1.5" disabled={busy} onClick={() => setConfirm("ban")}>
                      <Ban size={14} />Ban
                    </button>
                  )}
                </div>
              )}
            </div>
          </section>
        )}

        {!hasModeration && !canNick && !isSelf && !isOwner && (
          <p className="text-sm opacity-60">You don't have permission to moderate this member.</p>
        )}
      </div>
    </Modal>
  );
}

/** A role on/off chip; disabled when the caller can't change this specific grant. */
function RoleToggle({ community, member, role, on, busy, onToggle }: {
  community: ConcordCommunity | undefined; member: string; role: Role; on: boolean; busy: boolean; onToggle: () => void;
}) {
  const allowed = use$(() => community && canChangeMemberRole$(community, member, role.role_id), [community, member, role.role_id]) ?? false;
  const color = roleColor(role.color);
  if (!allowed) {
    // Read-only: keep held roles visibly "on" rather than greyed out as disabled buttons.
    return (
      <span className={`inline-flex items-center gap-1.5 h-8 px-3 rounded-full border text-sm ${on ? "border-base-content/20 bg-base-200" : "border-base-300 opacity-40"}`}
        title="You can't change this role for this member">
        <span className="w-2.5 h-2.5 rounded-full bg-base-content/40" style={{ background: color }} />
        {role.name}
      </span>
    );
  }
  return (
    <button
      className={`btn btn-sm gap-1.5 rounded-full font-normal ${on ? "btn-active border-base-content/20" : "btn-ghost border-base-300 opacity-70"}`}
      disabled={!allowed || busy}
      onClick={onToggle}
      aria-pressed={on}
      title={allowed ? (on ? `Remove ${role.name}` : `Give ${role.name}`) : "You can't change this role for this member"}
    >
      <span className="w-2.5 h-2.5 rounded-full bg-base-content/40" style={{ background: color }} />
      {role.name}
      {on && <Check size={13} />}
    </button>
  );
}
