import { useRef, useState } from "react";
import type { ReactNode } from "react";
import { distinctUntilChanged, map } from "rxjs";
import { Bug, DoorOpen, Hash, ImagePlus, Landmark, Link2, Network, RefreshCw, Shield, Trash2, Users } from "lucide-react";
import { useNavigate } from "react-router";
import { use$, useActiveAccount } from "applesauce-react/hooks";
import { useConcord } from "../hooks/use-concord";
import { useCommunity } from "../hooks/use-community";
import { useDevMode } from "../hooks/use-dev-mode";
import { clearCommunityReadState } from "../services/read-state";
import { UserAvatar, UserName } from "../components/User";
import { useCommunityImage, useDecryptedImage } from "../hooks/useDecryptedImage";
import { useCommunityUserSearch } from "../hooks/use-user-search";
import { PERM } from "@applesauce/concord";
import { MessageExpiration } from "../components/MessageExpiration";
import type { BlobPointer, PermName, Role } from "@applesauce/concord";
import { canChangeMemberRole$ } from "../helpers/role-grant-permission";
import { compareRoles, isCommunityRole, roleOrderPatch, roleRank } from "../helpers/roles";
import { hasPerm, isCurrentStaff, parsePermissions } from "@applesauce/concord/helpers";
import { ConfirmModal } from "../components/modals";
import { toastError, toastSuccess } from "../services/toasts";
import { CommunityDebugPage } from "../components/dev/CommunityDebug";
import { CommunityNetworkPage } from "../components/CommunityNetwork";
import { ChannelsPage } from "./channel-settings/ChannelsPage";
import { MembersPage } from "./community-members";
import { InvitesPage, useCanManageInvites } from "./community-invites";

type PageId = "overview" | "roles" | "members" | "channels" | "invites" | "network" | "advanced" | "debug";

const PAGES: { id: PageId; label: string; icon: ReactNode; devOnly?: boolean; invites?: boolean }[] = [
  { id: "overview", label: "Overview", icon: <Landmark size={18} /> },
  { id: "roles", label: "Roles", icon: <Shield size={18} /> },
  { id: "members", label: "Members", icon: <Users size={18} /> },
  { id: "channels", label: "Channels", icon: <Hash size={18} /> },
  { id: "invites", label: "Invites", icon: <Link2 size={18} />, invites: true },
  { id: "network", label: "Network", icon: <Network size={18} /> },
  { id: "advanced", label: "Advanced", icon: <RefreshCw size={18} />, devOnly: true },
  { id: "debug", label: "Debug", icon: <Bug size={18} />, devOnly: true },
];

const PERM_LABELS: Record<PermName, string> = {
  MANAGE_ROLES: "Manage Roles",
  MANAGE_CHANNELS: "Manage Channels",
  MANAGE_METADATA: "Manage Community",
  KICK: "Kick Members",
  BAN: "Ban Members",
  MANAGE_MESSAGES: "Manage Messages",
  CREATE_INVITE: "Create Invites",
  VIEW_AUDIT_LOG: "View Audit Log",
  MENTION_EVERYONE: "Mention Everyone",
  PIN_MESSAGES: "Pin Messages",
  VIEW_CHANNEL: "View Channel",
  SEND_MESSAGES: "Send Messages",
  SEND_IN_THREADS: "Send in Threads",
  ATTACH_FILES: "Attach Files",
  ADD_REACTIONS: "Add Reactions",
  READ_MESSAGE_HISTORY: "Read Message History",
  CONNECT: "Connect to Voice",
  SPEAK: "Speak",
  VIDEO: "Share Video",
  PRIORITY_SPEAKER: "Priority Speaker",
  MUTE_MEMBERS: "Mute Members",
  DEAFEN_MEMBERS: "Deafen Members",
  MOVE_MEMBERS: "Move Members",
  MODERATE_MEMBERS: "Time Out Members",
  MANAGE_NICKNAMES: "Manage Nicknames",
  CHANGE_NICKNAME: "Change Nickname",
};

// Each page below subscribes only the slices it renders, never the aggregate
// `state$` — that re-emits on every chat message (presence moves the member set),
// which would re-render the roles and channels UI on every message. These stable
// empties keep a slice's pre-fold value from being a fresh identity each render.
const NO_ROLES: Role[] = [];
const NO_MEMBERS: ReadonlySet<string> = new Set();
const NO_GRANTS: ReadonlyMap<string, string[]> = new Map();

/** Full-page community settings, with a sub-page per admin area. */
export function CommunitySettingsView({
  cid,
  page: pageParam,
  mobileNav,
  onSelectPage,
  onClose,
}: {
  cid: string;
  page: string;
  mobileNav: ReactNode;
  onSelectPage: (page: PageId) => void;
  onClose: () => void;
}) {
  const account = useActiveAccount();
  const community = useCommunity(cid);
  const metadata = use$(community?.metadata$);
  // Advanced (Refounding etc.) and Debug are developer-only areas — hide them from
  // the nav, and refuse to render them via a direct URL, unless dev mode is on.
  const devMode = useDevMode();
  // Invites is for members who can mint links or still hold links of their own.
  const canManageInvites = useCanManageInvites(cid);
  const visiblePages = PAGES.filter((p) => (devMode || !p.devOnly) && (canManageInvites || !p.invites));
  // Fall back to the overview page for an unknown/empty/hidden page value.
  const page: PageId = visiblePages.some((p) => p.id === pageParam) ? (pageParam as PageId) : "overview";

  if (!community) return null;
  const name = metadata?.name ?? community.material.name;
  const isOwner = account?.pubkey === community.material.owner;

  return (
    <div className="flex-1 flex min-w-0 bg-base-100 max-md:flex-col">
      <nav className="w-58 shrink-0 bg-base-200 px-2.5 py-4 overflow-y-auto flex flex-col gap-0.5 max-md:w-full max-md:safe-topnav max-md:flex-row max-md:items-center max-md:gap-1 max-md:py-2 max-md:overflow-x-auto max-md:overflow-y-hidden max-md:border-b max-md:border-base-300">
        {mobileNav}
        <div className="flex items-center gap-2.5 px-2 pt-1.5 pb-3 text-[11px] uppercase font-bold tracking-wide opacity-60 max-md:p-0 max-md:pr-1 max-md:shrink-0">
          <CommunityIcon name={name} cid={cid} />
          <span className="max-md:hidden">{name}</span>
        </div>
        {visiblePages.map((p) => (
          <button
            key={p.id}
            className={`btn btn-ghost btn-sm justify-start gap-2.5 w-full font-medium max-md:w-auto max-md:shrink-0 ${page === p.id ? "btn-active" : ""}`}
            onClick={() => onSelectPage(p.id)}
          >
            {p.icon}
            <span>{p.label}</span>
          </button>
        ))}
      </nav>
      <div className="flex-1 relative overflow-y-auto p-10 max-md:px-4 max-md:py-6">
        <div className={page === "debug" ? "w-full" : page === "members" || page === "channels" || page === "invites" ? "max-w-[880px]" : "max-w-[640px]"}>
          {page !== "debug" && <ControlKeyNotice cid={cid} />}
          {page === "overview" && <OverviewPage cid={cid} isOwner={isOwner} onClose={onClose} />}
          {page === "roles" && <RolesPage cid={cid} />}
          {page === "members" && <MembersPage cid={cid} />}
          {page === "channels" && <ChannelsPage cid={cid} />}
          {page === "invites" && <InvitesPage cid={cid} />}
          {page === "network" && <CommunityNetworkPage cid={cid} />}
          {page === "advanced" && <AdvancedPage cid={cid} />}
          {page === "debug" && <CommunityDebugPage cid={cid} />}
        </div>
      </div>
    </div>
  );
}

/** Key possession and current authority are separate in split-control communities. */
function ControlKeyNotice({ cid }: { cid: string }) {
  const community = useCommunity(cid);
  const account = useActiveAccount();
  const missingSigningKey = use$(() => community?.state$.pipe(
    map((state) => Boolean(account && state.material.control_pk && !state.material.control_root &&
      isCurrentStaff(state, account.pubkey))),
    distinctUntilChanged(),
  ), [community, account?.pubkey]) ?? false;
  if (!missingSigningKey) return null;
  return (
    <div className="alert alert-warning text-sm mb-5" role="status">
      <div>
        <p className="font-semibold">Admin access isn't set up on this device yet</p>
        <p>You can read this community, but you can't change its settings from here yet.
          Restore your community keys from another device, or retry sync from the connection status.
          If that doesn't help, ask the owner to give you your role again.</p>
      </div>
    </div>
  );
}

function CommunityIcon({ name, cid }: { name: string; cid: string }) {
  const community = useCommunity(cid);
  const iconUrl = useDecryptedImage(community, "icon");
  return (
    <span className="inline-flex items-center justify-center w-7 h-7 rounded-lg overflow-hidden bg-base-300 font-semibold text-base-content shrink-0 text-[11px]">
      {iconUrl ? <img className="w-full h-full object-cover" src={iconUrl} alt="" /> : name.slice(0, 2).toUpperCase()}
    </span>
  );
}

// ---- Overview (metadata + images + dissolve) -----------------------------

function OverviewPage({ cid, isOwner, onClose }: { cid: string; isOwner: boolean; onClose: () => void }) {
  const client = useConcord();
  const account = useActiveAccount();
  const community = useCommunity(cid);
  const navigate = useNavigate();
  const metadata = use$(community?.metadata$);
  const dissolved = use$(community?.dissolved$) ?? false;
  const canManageMetadata = (use$(() => community?.can$(PERM.MANAGE_METADATA), [community]) ?? false) && !dissolved;
  const devMode = useDevMode();
  const [name, setName] = useState(() => metadata?.name ?? community?.material.name ?? "");
  const [description, setDescription] = useState(() => metadata?.description ?? "");
  const [busy, setBusy] = useState(false);
  const [leaveOpen, setLeaveOpen] = useState(false);

  // Leaving is available to every member (no permission needed) — tombstone the
  // membership, purge the community's decrypted rumor caches and read cursors
  // (which are meaningless once the plaintext is gone), then leave settings.
  async function leave() {
    await client.leave(cid);
    if (account) clearCommunityReadState(account.pubkey, cid);
    onClose();
    navigate("/");
  }

  async function save() {
    if (!canManageMetadata) return;
    setBusy(true);
    try {
      await community?.admin.editMetadata({ name: name.trim(), description: description.trim() });
      toastSuccess("Community settings saved");
    } catch (e) {
      // editMetadata asserts the 64-byte name / 10000-byte description caps on
      // the *merged* result. The caps are on UTF-8 bytes, so a name well inside
      // the input's 64-character limit can still be refused.
      toastError(e, "Failed to save community settings");
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <h2 className="text-2xl font-bold mb-1">Overview</h2>
      <p className="text-sm opacity-70 leading-relaxed mb-5">The community's name, description, and images. Members see these everywhere.</p>
      {canManageMetadata && (
        <div className="mb-4">
          <label className="label text-xs font-semibold uppercase opacity-70">Images</label>
          <div className="flex flex-wrap gap-5 items-start">
            <ImageField cid={cid} which="icon" pointer={metadata?.icon} disabled={dissolved} />
            <ImageField cid={cid} which="banner" pointer={metadata?.banner} disabled={dissolved} />
          </div>
        </div>
      )}
      {canManageMetadata ? <>
      <div className="mb-4">
        <label className="label text-xs font-semibold uppercase opacity-70">Name</label>
        <input className="input input-bordered w-full" value={name} onChange={(e) => setName(e.target.value)} maxLength={64} />
      </div>
      <div className="mb-4">
        <label className="label text-xs font-semibold uppercase opacity-70">Description</label>
        <textarea className="textarea textarea-bordered w-full" value={description} onChange={(e) => setDescription(e.target.value)} rows={3} />
      </div>
      <div className="flex items-center gap-3.5 mt-5">
        <button className="btn btn-primary" onClick={save} disabled={busy}>
          {busy ? "Saving…" : "Save changes"}
        </button>
      </div>
      </> : <dl className="space-y-4">
        <div><dt className="text-xs font-semibold uppercase opacity-70">Name</dt><dd>{metadata?.name ?? community?.material.name}</dd></div>
        <div><dt className="text-xs font-semibold uppercase opacity-70">Description</dt><dd className="whitespace-pre-wrap">{metadata?.description || "No description."}</dd></div>
      </dl>}
      {community && <MessageExpiration community={community} />}
      {devMode && (
        <div className="mt-6 mb-4">
          <label className="label text-xs font-semibold uppercase opacity-70">Community ID</label>
          <div className="rounded-box bg-base-200 border border-base-300 p-3 font-mono text-xs break-all opacity-70">{cid}</div>
        </div>
      )}
      <h3 className="text-sm uppercase tracking-wide opacity-70 font-semibold mt-6 mb-2">Danger zone</h3>
      <div className="flex flex-wrap gap-3">
        <button className="btn btn-error btn-outline gap-2" onClick={() => setLeaveOpen(true)}>
          <DoorOpen size={18} />
          Leave community
        </button>
        {isOwner && !dissolved && (
          <button
            className="btn btn-error"
            onClick={async () => {
              if (confirm("Dissolve this community permanently? This cannot be undone.")) {
                await community?.admin.dissolve();
                onClose();
              }
            }}
          >
            Dissolve community
          </button>
        )}
      </div>

      {leaveOpen && (
        <ConfirmModal
          title={`Leave ${name}?`}
          danger
          confirmLabel="Leave community"
          onClose={() => setLeaveOpen(false)}
          onConfirm={leave}
          body={
            <p>
              You'll be removed from <strong>{name}</strong> and it will disappear from your list. You
              can rejoin later with an invite link.
            </p>
          }
        />
      )}
    </>
  );
}

function ImageField({
  cid,
  which,
  pointer,
  disabled,
}: {
  cid: string;
  which: "icon" | "banner";
  pointer: BlobPointer | undefined;
  disabled: boolean;
}) {
  const community = useCommunity(cid);
  const { src: url, reason } = useCommunityImage(community, which);
  const inputRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);

  async function onFile(file: File) {
    setBusy(true);
    try {
      await community?.admin.setCommunityImage(which, file);
    } catch (e) {
      toastError(e, "Upload failed");
    } finally {
      setBusy(false);
    }
  }

  const previewSize = which === "icon" ? "w-16 h-16 rounded-xl" : "w-40 h-16 rounded-lg max-sm:w-32";
  return (
    <div className={`flex flex-col gap-1.5 ${which === "banner" ? "flex-1" : ""}`}>
      <span className="text-xs opacity-60">{which === "icon" ? "Icon" : "Banner"}</span>
      <div className="flex items-center gap-2">
        <button
          type="button"
          className={`flex items-center justify-center overflow-hidden border border-dashed border-base-300 bg-base-200 text-base-content/60 cursor-pointer hover:border-primary hover:text-base-content disabled:opacity-60 disabled:cursor-default ${previewSize}`}
          disabled={disabled || busy}
          onClick={() => inputRef.current?.click()}
          title={url ? "Replace" : "Upload"}
        >
          {url ? <img className="w-full h-full object-cover" src={url} alt="" /> : busy ? <span className="loading loading-spinner loading-sm" /> : <ImagePlus size={20} />}
        </button>
        {pointer && !busy && (
          <button
            type="button"
            className="btn btn-ghost btn-sm btn-square"
            title={`Remove ${which}`}
            disabled={disabled}
            onClick={() => {
              // Routes through editMetadata, which asserts the name/description
              // byte caps on the merged result — so it can be refused over a
              // pre-existing over-cap field this action never touched.
              void Promise.resolve().then(() => community?.admin.removeCommunityImage(which)).catch((e: unknown) =>
                toastError(e, "Remove failed"),
              );
            }}
          >
            <Trash2 size={16} />
          </button>
        )}
      </div>
      <input
        ref={inputRef}
        type="file"
        accept="image/png,image/jpeg,image/gif,image/webp"
        hidden
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (file) onFile(file);
        }}
      />
      {busy && <span className="text-xs opacity-60">Encrypting & uploading…</span>}
      {reason === "unsupported-type" && <span className="text-xs text-warning">Unsupported image (including legacy SVG). Replace with PNG, JPEG, GIF or WebP.</span>}
      {reason === "download-failed" && <span className="text-xs text-warning">Image unavailable. Check the media server connection.</span>}
      {reason && reason !== "absent" && reason !== "unsupported-type" && reason !== "download-failed" &&
        <span className="text-xs text-warning">Image unavailable ({reason}).</span>}
    </div>
  );
}

// ---- Roles ---------------------------------------------------------------

function RolesPage({ cid }: { cid: string }) {
  const community = useCommunity(cid);
  const roles = use$(community?.roles$) ?? NO_ROLES;
  const dissolved = use$(community?.dissolved$) ?? false;
  const canManageRoles = use$(() => community?.can$(PERM.MANAGE_ROLES), [community]) ?? false;
  // A deleted role confers no permissions or rank but stays in `roles$` so history
  // can still resolve it — it has no place in an editor listing live roles.
  const serverRoles = roles.filter(isCommunityRole).sort(compareRoles);
  const ranked = use$(() => community?.state$.pipe(
    map((state) => state.everyone !== undefined), distinctUntilChanged(),
  ), [community]) ?? false;
  const [tab, setTab] = useState<string>(serverRoles[0]?.role_id ?? "new");

  const canCreate = canManageRoles && !dissolved;
  const selectedRole = serverRoles.find((r) => r.role_id === tab) ?? (!canCreate ? serverRoles[0] : undefined);
  const activeTab = selectedRole ? selectedRole.role_id : "new";
  const newRolePosition = Math.max(0, ...roles.flatMap((role) => role.position === undefined ? [] : [role.position])) + 1;

  return (
    <>
      <h2 className="text-2xl font-bold mb-1">Roles</h2>
      <p className="text-sm opacity-70 leading-relaxed mb-5">Roles bundle permissions you can grant to members. The owner is always supreme.</p>
      <div className="tabs tabs-boxed mb-5 overflow-x-auto flex-nowrap">
        {serverRoles.map((r) => (
          <button key={r.role_id} className={`tab shrink-0 ${activeTab === r.role_id ? "tab-active" : ""}`} onClick={() => setTab(r.role_id)}>
            {r.name}
          </button>
        ))}
        {canCreate && <button className={`tab shrink-0 ${activeTab === "new" ? "tab-active" : ""}`} onClick={() => setTab("new")}>
          New role
        </button>}
      </div>

      {activeTab === "new" ? (
        canCreate ? <NewRolePanel key={String(ranked)} cid={cid} position={newRolePosition} ranked={ranked} canCreate={canCreate} /> :
          <p className="text-sm opacity-70">Select a role to view its permissions.</p>
      ) : selectedRole ? (
        <RolePanel cid={cid} role={selectedRole} dissolved={dissolved} onDeleted={() => setTab("new")} />
      ) : null}
    </>
  );
}

function NewRolePanel({ cid, position, ranked, canCreate }: { cid: string; position: number; ranked: boolean; canCreate: boolean }) {
  const community = useCommunity(cid);
  const [name, setName] = useState("");
  const [rank, setRank] = useState("");
  const [perms, setPerms] = useState<Set<PermName>>(new Set());
  const [busy, setBusy] = useState(false);

  function toggle(p: PermName) {
    const next = new Set(perms);
    if (next.has(p)) next.delete(p);
    else next.add(p);
    setPerms(next);
  }

  async function create() {
    if (!canCreate) return;
    setBusy(true);
    try {
      let bits = 0n;
      for (const p of perms) bits |= PERM[p];
      await community?.admin.createRole(name.trim(), ranked ? rank : position, bits);
      setName("");
      setPerms(new Set());
      toastSuccess("Role created");
    } catch (e) {
      toastError(e, "Create role failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <h3 className="text-sm uppercase tracking-wide opacity-70 font-semibold mb-2">Create role</h3>
      {!canCreate && <p className="text-sm opacity-70 leading-relaxed mb-5">You need Manage Roles permission to create roles.</p>}
      <div className="mb-4">
        <label className="label text-xs font-semibold uppercase opacity-70">Role name</label>
        <input className="input input-bordered w-full" value={name} onChange={(e) => setName(e.target.value)} placeholder="Moderator" maxLength={64} disabled={!canCreate} />
      </div>
      <div className="mb-4">
        {ranked && <>
          <label className="label text-xs font-semibold uppercase opacity-70">Rank key</label>
          <input className="input input-bordered w-full" value={rank} onChange={(e) => setRank(e.target.value)}
            maxLength={32} placeholder="e.g. V" disabled={!canCreate} />
          <p className="text-sm opacity-70">ASCII letters and digits, not ending in zero. Lower keys have higher authority; uppercase sorts before lowercase.</p>
        </>}
      </div>
      <div className="mb-4">
        <label className="label text-xs font-semibold uppercase opacity-70">Permissions</label>
        {(Object.keys(PERM) as PermName[]).map((p) => (
          <div key={p} className="flex items-center gap-2.5 py-1">
            <input type="checkbox" className="checkbox checkbox-sm" id={`new-${p}`} checked={perms.has(p)} onChange={() => toggle(p)} disabled={!canCreate} />
            <label htmlFor={`new-${p}`} className="cursor-pointer text-sm">
              {PERM_LABELS[p]}
            </label>
          </div>
        ))}
      </div>
      <div className="flex items-center gap-3.5 mt-5">
        <button className="btn btn-primary" onClick={create} disabled={!canCreate || !name.trim() || (ranked && !rank) || busy}>
          Create role
        </button>
      </div>
    </>
  );
}

function RolePanel({ cid, role, dissolved, onDeleted }: { cid: string; role: Role; dissolved: boolean; onDeleted: () => void }) {
  const community = useCommunity(cid);
  const members = use$(community?.members$) ?? NO_MEMBERS;
  const grants = use$(community?.grants$) ?? NO_GRANTS;
  const rank = roleRank(role);
  const canManageRole = use$(() => community?.can$(PERM.MANAGE_ROLES, rank), [community, rank]) ?? false;
  const [seededRole, setSeededRole] = useState(role.role_id);
  const [name, setName] = useState(role.name);
  const [position, setPosition] = useState(String(rank));
  const [color, setColor] = useState(role.color ? `#${role.color.toString(16).padStart(6, "0")}` : "#5865f2");
  const [perms, setPerms] = useState<Set<PermName>>(() => rolePermSet(role));
  const [memberQuery, setMemberQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);

  if (role.role_id !== seededRole) {
    setSeededRole(role.role_id);
    setName(role.name);
    setPosition(String(rank));
    setColor(role.color ? `#${role.color.toString(16).padStart(6, "0")}` : "#5865f2");
    setPerms(rolePermSet(role));
    setMemberQuery("");
  }

  const canManage = canManageRole && !dissolved;
  const holders = [...members].filter((m) => (grants.get(m) ?? []).includes(role.role_id)).sort();
  const { search } = useCommunityUserSearch(community);
  const owner = community?.material.owner;
  const results = search(memberQuery, { exclude: owner ? [owner, ...holders] : holders });

  function toggle(p: PermName) {
    const next = new Set(perms);
    if (next.has(p)) next.delete(p);
    else next.add(p);
    setPerms(next);
  }

  async function run(action: () => Promise<unknown> | undefined) {
    if (!canManage) return;
    setBusy(true);
    try {
      await action();
    } catch (e) {
      toastError(e, "Role update failed");
    } finally {
      setBusy(false);
    }
  }

  async function save() {
    await run(async () => {
      let bits = 0n;
      for (const p of perms) bits |= PERM[p];
      const parsedColor = Number.parseInt(color.replace(/^#/, ""), 16);
      await community?.admin.editRole(role.role_id, {
        name: name.trim(),
        ...roleOrderPatch(role, position),
        permissions: bits.toString(),
        color: Number.isFinite(parsedColor) ? parsedColor : 0,
      });
      toastSuccess("Role saved");
    });
  }

  async function removeMember(member: string) {
    await run(() => community?.admin.grantRoles(member,
      (grants.get(member) ?? []).filter((rid) => rid !== role.role_id)));
  }

  async function addMember(member: string) {
    await run(async () => {
      const next = new Set(grants.get(member) ?? []);
      next.add(role.role_id);
      await community?.admin.grantRoles(member, [...next]);
      setMemberQuery("");
    });
  }

  return (
    <>
      <h3 className="text-sm uppercase tracking-wide opacity-70 font-semibold mb-2">{canManage ? "Edit role" : role.name}</h3>
      {canManage ? <>
      <div className="grid grid-cols-2 gap-4 mb-4 max-sm:grid-cols-1">
        <div>
          <label className="label text-xs font-semibold uppercase opacity-70">Role name</label>
          <input className="input input-bordered w-full" value={name} onChange={(e) => setName(e.target.value)} maxLength={64} disabled={!canManage} />
        </div>
        <div>
          <label className="label text-xs font-semibold uppercase opacity-70">{role.rank === undefined ? "Position" : "Rank key"}</label>
          <input className="input input-bordered w-full" type={role.rank === undefined ? "number" : "text"} min={1}
            value={position} onChange={(e) => setPosition(e.target.value)} disabled={!canManage} />
        </div>
      </div>
      <div className="mb-4">
        <label className="label text-xs font-semibold uppercase opacity-70">Color</label>
        <input className="input input-bordered w-full max-w-40" type="color" value={color} onChange={(e) => setColor(e.target.value)} disabled={!canManage} />
      </div>
      <div className="mb-4">
        <label className="label text-xs font-semibold uppercase opacity-70">Permissions</label>
        {(Object.keys(PERM) as PermName[]).map((p) => (
          <div key={p} className="flex items-center gap-2.5 py-1">
            <input type="checkbox" className="checkbox checkbox-sm" id={`${role.role_id}-${p}`} checked={perms.has(p)} onChange={() => toggle(p)} disabled={!canManage} />
            <label htmlFor={`${role.role_id}-${p}`} className="cursor-pointer text-sm">
              {PERM_LABELS[p]}
            </label>
          </div>
        ))}
      </div>
      <div className="flex items-center gap-3.5 mt-5 mb-7">
        <button className="btn btn-primary" onClick={save} disabled={!canManage || !name.trim() || busy}>
          {busy ? "Saving…" : "Save changes"}
        </button>
        <button className="btn btn-error btn-outline gap-2 ml-auto" onClick={() => setDeleteOpen(true)} disabled={!canManage || busy}>
          <Trash2 size={16} />
          Delete role
        </button>
      </div>
      </> : <dl className="space-y-3">
        <div><dt className="text-xs font-semibold uppercase opacity-70">{role.rank === undefined ? "Position" : "Rank key"}</dt><dd>{rank}</dd></div>
        <div><dt className="text-xs font-semibold uppercase opacity-70">Permissions</dt><dd>{[...rolePermSet(role)].map((p) => PERM_LABELS[p]).join(", ") || "None"}</dd></div>
      </dl>}

      {deleteOpen && canManage && (
        <ConfirmModal
          title={`Delete ${role.name}?`}
          danger
          confirmLabel="Delete role"
          onClose={() => setDeleteOpen(false)}
          onConfirm={async () => {
            await community?.admin.deleteRole(role.role_id);
            onDeleted();
          }}
          body={
            <p>
              <strong>{role.name}</strong> stops conferring its permissions and rank to the{" "}
              {holders.length} member{holders.length === 1 ? "" : "s"} holding it, and disappears
              from this list. It stays readable in history, and members keep the grant itself — so
              restoring the role would hand their authority straight back.
            </p>
          }
        />
      )}

      <h3 className="text-sm uppercase tracking-wide opacity-70 font-semibold mt-6 mb-2">Members</h3>
      {holders.length === 0 && <p className="text-sm opacity-70 leading-relaxed mb-3">No members have this role.</p>}
      {holders.map((m) => (
        <div key={m} className="flex items-center gap-2.5 p-2 rounded-lg hover:bg-base-200">
          <UserAvatar pubkey={m} />
          <div className="font-medium min-w-0 truncate"><UserName pubkey={m} /></div>
          {canManage && <RoleGrantButton cid={cid} member={m} roleId={role.role_id} busy={busy} className="btn btn-ghost btn-sm ml-auto" onClick={() => removeMember(m)}>Remove</RoleGrantButton>}
        </div>
      ))}

      {canManage && <>
        <h3 className="text-sm uppercase tracking-wide opacity-70 font-semibold mt-6 mb-2">Add member</h3>
        <input className="input input-bordered w-full" value={memberQuery} onChange={(e) => setMemberQuery(e.target.value)} placeholder="Search members by name or npub" />
        <div className="mt-2 rounded-box border border-base-300 overflow-hidden">
          {results.length === 0 ? (
            <div className="p-3 text-sm opacity-70">No matching members.</div>
          ) : (
            results.map((c) => (
              <RoleGrantButton key={c.pubkey} cid={cid} member={c.pubkey} roleId={role.role_id} busy={busy} className="w-full flex items-center gap-2.5 p-2 hover:bg-base-200 text-left min-w-0" onClick={() => addMember(c.pubkey)}>
                <UserAvatar pubkey={c.pubkey} />
                <span className="font-medium truncate">{c.name}</span>
                <span className="text-xs opacity-60 ml-auto truncate max-sm:hidden">{c.npub}</span>
              </RoleGrantButton>
            ))
          )}
        </div>
      </>}
    </>
  );
}

function rolePermSet(role: Role): Set<PermName> {
  const bits = parsePermissions(role.permissions);
  return new Set((Object.keys(PERM) as PermName[]).filter((p) => hasPerm(bits, PERM[p])));
}

function RoleGrantButton({ cid, member, roleId, busy, onClick, children, className }: {
  cid: string; member: string; roleId: string; busy?: boolean;
  onClick: () => void; children: ReactNode; className: string;
}) {
  const community = useCommunity(cid);
  const allowed = use$(() => community && canChangeMemberRole$(community, member, roleId), [community, member, roleId]) ?? false;
  if (!allowed) return null;
  return <button className={className} disabled={busy} onClick={onClick}>{children}</button>;
}

// ---- Advanced (testing/debug actions) ------------------------------------

function AdvancedPage({ cid }: { cid: string }) {
  const community = useCommunity(cid);
  const members = use$(community?.members$) ?? NO_MEMBERS;
  const metadata = use$(community?.metadata$);
  // Refounding requires ownership or BAN; the owner holds every bit, so asking
  // for BAN covers both.
  const dissolved = use$(community?.dissolved$) ?? false;
  const canRekey = (use$(() => community?.can$(PERM.BAN), [community]) ?? false) && !dissolved;
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);

  async function doRekey() {
    if (!canRekey) return;
    setBusy(true);
    try {
      // A community-wide epoch rotation is a no-exclude Refounding (CORD-06):
      // keep every current member, remove no one.
      await community?.admin.refound({ keep: [...members] });
      toastSuccess("Epoch rotated");
    } catch (e) {
      toastError(e, "Rekey failed");
    } finally {
      setBusy(false);
      setConfirm(false);
    }
  }

  return (
    <>
      <h2 className="text-2xl font-bold mb-1">Advanced</h2>
      <p className="text-sm opacity-70 leading-relaxed mb-5">Testing and maintenance actions. These are safe but disruptive.</p>

      <h3 className="text-sm uppercase tracking-wide opacity-70 font-semibold mt-6 mb-2">Danger zone</h3>
      <div className="mb-4">
        <label className="label text-xs font-semibold uppercase opacity-70">Rotate epoch (Rekey)</label>
        <p className="text-sm opacity-70 leading-relaxed mb-5">
          Forces a community-wide epoch rotation (a no-exclude Refounding, CORD-06). Rolls
          <code> community_root</code> forward, re-keys every channel and voice room, and
          triggers a brief re-sync for other members. No one is removed — useful for
          testing the rotation path.
        </p>
        {canRekey ? (
          <button className="btn btn-error" disabled={busy} onClick={() => setConfirm(true)}>
            {busy ? "Rotating…" : "Rotate epoch"}
          </button>
        ) : (
          <p className="text-sm opacity-70 leading-relaxed mb-5">Requires ownership or the Ban Members permission.</p>
        )}
      </div>

      {confirm && canRekey && (
        <ConfirmModal
          title="Rotate epoch"
          danger
          confirmLabel="Rotate epoch"
          onClose={() => setConfirm(false)}
          onConfirm={doRekey}
          body={
            <>
              <p>
                This rotates <strong>{metadata?.name ?? community?.material.name}</strong> to
                the next epoch. Every channel key and voice room is re-keyed; other members
                will see a brief re-sync as they follow the rotation forward.
              </p>
              <p className="text-sm opacity-70 leading-relaxed">
                No members are removed. This cannot be quietly undone.
              </p>
            </>
          }
        />
      )}
    </>
  );
}
