import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import { distinctUntilChanged, map } from "rxjs";
import { ChevronLeft, ChevronRight, Crown, Plus, Trash2, Users } from "lucide-react";
import { use$ } from "applesauce-react/hooks";
import { PERM } from "@applesauce/concord";
import type { PermName, Role } from "@applesauce/concord";
import { hasPerm, parsePermissions, rankKeyBetween } from "@applesauce/concord/helpers";
import { useCommunity } from "../hooks/use-community";
import { useCommunityUserSearch } from "../hooks/use-user-search";
import { UserAvatar, UserName } from "../components/User";
import { ConfirmModal, Modal } from "../components/modals";
import { canChangeMemberRole$ } from "../helpers/role-grant-permission";
import { compareRoles, isCommunityRole, roleColor, roleOrderPatch, roleRank } from "../helpers/roles";
import { toastError, toastSuccess } from "../services/toasts";

/** The pseudo role id the route uses for `@everyone`'s defaults. */
export const EVERYONE = "everyone";

const PERM_GROUPS: { title: string; perms: [PermName, string][] }[] = [
  {
    title: "Community",
    perms: [
      ["MANAGE_METADATA", "Manage community"],
      ["MANAGE_CHANNELS", "Manage channels"],
      ["MANAGE_ROLES", "Manage roles"],
      ["CREATE_INVITE", "Create invites"],
      ["VIEW_AUDIT_LOG", "View audit log"],
    ],
  },
  {
    title: "Moderation",
    perms: [
      ["KICK", "Kick members"],
      ["BAN", "Ban members"],
      ["MODERATE_MEMBERS", "Time out members"],
      ["MANAGE_MESSAGES", "Manage messages"],
      ["PIN_MESSAGES", "Pin messages"],
      ["MANAGE_NICKNAMES", "Manage nicknames"],
      ["MENTION_EVERYONE", "Mention everyone"],
    ],
  },
  {
    title: "Chat",
    perms: [
      ["VIEW_CHANNEL", "View channels"],
      ["READ_MESSAGE_HISTORY", "Read message history"],
      ["SEND_MESSAGES", "Send messages"],
      ["SEND_IN_THREADS", "Reply in threads"],
      ["ATTACH_FILES", "Attach files"],
      ["ADD_REACTIONS", "Add reactions"],
      ["CHANGE_NICKNAME", "Change own nickname"],
    ],
  },
  {
    title: "Voice",
    perms: [
      ["CONNECT", "Join calls"],
      ["SPEAK", "Speak"],
      ["VIDEO", "Share video"],
      ["PRIORITY_SPEAKER", "Priority speaker"],
      ["MUTE_MEMBERS", "Mute members"],
      ["DEAFEN_MEMBERS", "Deafen members"],
      ["MOVE_MEMBERS", "Move members"],
    ],
  },
];

// Any bit a later SDK adds still gets a switch rather than silently vanishing from the editor.
const GROUPED = new Set(PERM_GROUPS.flatMap((g) => g.perms.map(([p]) => p)));
const UNGROUPED = (Object.keys(PERM) as PermName[]).filter((p) => !GROUPED.has(p));
if (UNGROUPED.length) PERM_GROUPS.push({ title: "Other", perms: UNGROUPED.map((p) => [p, p.toLowerCase().replace(/_/g, " ")]) });

const NO_ROLES: Role[] = [];
const NO_MEMBERS: ReadonlySet<string> = new Set();
const NO_GRANTS: ReadonlyMap<string, string[]> = new Map();

function RoleDot({ color, size = "size-3" }: { color: number | undefined; size?: string }) {
  const css = roleColor(color);
  return <span className={`inline-block ${size} rounded-full shrink-0 ${css ? "" : "bg-base-content/30"}`} style={css ? { backgroundColor: css } : undefined} />;
}

function plural(n: number, word: string) {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

/** The roles page: a hierarchy list that opens one role (or `@everyone`) at a time. */
export function RolesPage({ cid, roleId, onSelectRole }: { cid: string; roleId?: string; onSelectRole: (roleId?: string) => void }) {
  const community = useCommunity(cid);
  const roles = use$(community?.roles$) ?? NO_ROLES;
  const grants = use$(community?.grants$) ?? NO_GRANTS;
  const members = use$(community?.members$) ?? NO_MEMBERS;
  const rolesV2 = use$(community?.rolesV2$) ?? false;
  const dissolved = use$(community?.dissolved$) ?? false;
  const canManageRoles = (use$(() => community?.can$(PERM.MANAGE_ROLES), [community]) ?? false) && !dissolved;
  const [createOpen, setCreateOpen] = useState(false);

  // A deleted role confers no permissions or rank; it stays in `roles$` only so history can resolve it.
  const live = roles.filter(isCommunityRole).sort(compareRoles);
  const holderCount = (id: string) => [...members].filter((m) => (grants.get(m) ?? []).includes(id)).length;

  if (roleId === EVERYONE && rolesV2) return <EveryoneDetail cid={cid} onBack={() => onSelectRole()} />;
  if (roleId) {
    const role = live.find((r) => r.role_id === roleId);
    if (role) return <RoleDetail key={role.role_id} cid={cid} role={role} roles={live} onBack={() => onSelectRole()} />;
  }

  return (
    <>
      <div className="flex items-center gap-4 mb-5">
        <div className="flex-1 min-w-0">
          <h2 className="text-2xl font-bold mb-1">Roles</h2>
          <p className="text-sm opacity-70">Higher roles manage the ones below them.</p>
        </div>
        {canManageRoles && (
          <button className="btn btn-primary gap-2" onClick={() => setCreateOpen(true)}>
            <Plus size={18} />
            Create role
          </button>
        )}
      </div>

      <div className="rounded-box border border-base-300 divide-y divide-base-300 overflow-hidden">
        <div className="flex items-center gap-3 p-4">
          <Crown size={18} className="text-warning shrink-0" />
          <span className="font-semibold flex-1">Owner</span>
          <span className="text-sm opacity-60">Every permission</span>
        </div>
        {live.map((role) => (
          <button key={role.role_id} className="w-full flex items-center gap-3 p-4 text-left hover:bg-base-200" onClick={() => onSelectRole(role.role_id)}>
            <RoleDot color={role.color} />
            <span className="font-semibold flex-1 min-w-0 truncate">{role.name}</span>
            <span className="text-sm opacity-60 flex items-center gap-1.5 shrink-0">
              <Users size={14} />
              {holderCount(role.role_id)}
            </span>
            <ChevronRight size={18} className="opacity-50 shrink-0" />
          </button>
        ))}
        {rolesV2 && (
          <button className="w-full flex items-center gap-3 p-4 text-left hover:bg-base-200" onClick={() => onSelectRole(EVERYONE)}>
            <RoleDot color={0} />
            <span className="font-semibold flex-1">@everyone</span>
            <span className="text-sm opacity-60">All members</span>
            <ChevronRight size={18} className="opacity-50 shrink-0" />
          </button>
        )}
      </div>
      {live.length === 0 && <p className="text-sm opacity-70 mt-3">No roles yet.</p>}

      {createOpen && (
        <CreateRoleModal cid={cid} roles={live} ranked={rolesV2} allRoles={roles} onClose={() => setCreateOpen(false)} onCreated={onSelectRole} />
      )}
    </>
  );
}

function CreateRoleModal({ cid, roles, allRoles, ranked, onClose, onCreated }: {
  cid: string; roles: Role[]; allRoles: Role[]; ranked: boolean; onClose: () => void; onCreated: (roleId: string) => void;
}) {
  const community = useCommunity(cid);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function create() {
    if (!community || !name.trim()) return;
    setBusy(true);
    setError(null);
    try {
      // New roles start at the bottom of the hierarchy, holding no permissions.
      const lowest = roles.at(-1)?.rank;
      const order = ranked
        ? rankKeyBetween(lowest, undefined)
        : Math.max(0, ...allRoles.flatMap((r) => (r.position === undefined ? [] : [r.position]))) + 1;
      const id = await community.admin.createRole(name.trim(), order, 0n);
      onClose();
      onCreated(id);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  }

  return (
    <Modal onClose={busy ? () => {} : onClose}>
      <h2 className="text-lg font-bold mb-3">Create role</h2>
      <input
        className="input input-bordered w-full"
        value={name}
        onChange={(e) => setName(e.target.value)}
        onKeyDown={(e) => e.key === "Enter" && create()}
        placeholder="Role name"
        maxLength={64}
        autoFocus
      />
      {error && <div className="alert alert-error text-sm mt-3">{error}</div>}
      <div className="modal-action">
        <button className="btn btn-ghost" disabled={busy} onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" disabled={busy || !name.trim()} onClick={create}>
          {busy ? "Creating…" : "Create"}
        </button>
      </div>
    </Modal>
  );
}

// ---- One role -------------------------------------------------------------

type Tab = "permissions" | "members" | "display";

function permSet(permissions: string | undefined): Set<PermName> {
  const bits = permissions === undefined ? 0n : parsePermissions(permissions);
  return new Set((Object.keys(PERM) as PermName[]).filter((p) => hasPerm(bits, PERM[p])));
}

function permBits(perms: Set<PermName>): string {
  let bits = 0n;
  for (const p of perms) bits |= PERM[p];
  return bits.toString();
}

function colorHex(color: number | undefined) {
  return roleColor(color) ?? "#99aab5";
}

function DetailHeader({ onBack, title, subtitle, dot }: { onBack: () => void; title: string; subtitle: string; dot: number | undefined }) {
  return (
    <>
      <button className="btn btn-ghost gap-1 -ml-3 mb-3" onClick={onBack}>
        <ChevronLeft size={18} />
        Roles
      </button>
      <div className="flex items-center gap-3 mb-5">
        <RoleDot color={dot} size="size-4" />
        <div className="min-w-0">
          <h2 className="text-2xl font-bold truncate">{title}</h2>
          <p className="text-sm opacity-70">{subtitle}</p>
        </div>
      </div>
    </>
  );
}

function RoleDetail({ cid, role, roles, onBack }: { cid: string; role: Role; roles: Role[]; onBack: () => void }) {
  const community = useCommunity(cid);
  const members = use$(community?.members$) ?? NO_MEMBERS;
  const grants = use$(community?.grants$) ?? NO_GRANTS;
  const dissolved = use$(community?.dissolved$) ?? false;
  const rank = roleRank(role);
  const canManage = (use$(() => community?.can$(PERM.MANAGE_ROLES, rank), [community, rank]) ?? false) && !dissolved;
  const [tab, setTab] = useState<Tab>("permissions");
  const holders = [...members].filter((m) => (grants.get(m) ?? []).includes(role.role_id)).sort();

  // One draft across the Permissions and Display tabs, saved from a bar that only appears once something changed.
  // `mentionable` is a Roles v2 field (CORD-04 §2); legacy roles have none.
  const ranked = role.rank !== undefined;
  const mentionable = role.rank !== undefined && role.mentionable === true;
  const seed = () => ({
    name: role.name, color: colorHex(role.color), position: String(rank), perms: permSet(role.permissions), mentionable,
  });
  const [draft, setDraft] = useState(seed);
  const original = seed();
  const dirty = draft.name !== original.name || draft.color !== original.color || draft.position !== original.position ||
    permBits(draft.perms) !== permBits(original.perms) || draft.mentionable !== original.mentionable;
  const [saving, setSaving] = useState(false);

  async function save() {
    if (!community) return;
    setSaving(true);
    try {
      const parsed = Number.parseInt(draft.color.replace(/^#/, ""), 16);
      await community.admin.editRole(role.role_id, {
        name: draft.name.trim(),
        ...(role.rank === undefined ? roleOrderPatch(role, draft.position) : {}),
        permissions: permBits(draft.perms),
        color: Number.isFinite(parsed) ? parsed : 0,
        ...(ranked ? { mentionable: draft.mentionable } : {}),
      });
      toastSuccess("Role saved");
    } catch (e) {
      toastError(e, "Couldn't save role");
    } finally {
      setSaving(false);
    }
  }

  // Adopt remote edits while nothing is pending locally.
  const remote = `${role.name}|${role.color}|${rank}|${role.permissions}|${mentionable}`;
  useEffect(() => {
    if (!dirty) setDraft(seed());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [remote]);

  const tabs: [Tab, string][] = [
    ["permissions", "Permissions"],
    ["members", `Members (${holders.length})`],
    ["display", "Display"],
  ];

  return (
    <div className={dirty ? "pb-20" : ""}>
      <DetailHeader onBack={onBack} title={role.name} subtitle={plural(holders.length, "member")} dot={role.color} />
      <div role="tablist" className="tabs tabs-border mb-5">
        {tabs.map(([id, label]) => (
          <button key={id} role="tab" className={`tab ${tab === id ? "tab-active" : ""}`} onClick={() => setTab(id)}>
            {label}
          </button>
        ))}
      </div>

      {tab === "permissions" && (
        <PermissionEditor perms={draft.perms} editable={canManage} onChange={(perms) => setDraft({ ...draft, perms })} />
      )}
      {tab === "members" && <RoleMembers cid={cid} role={role} holders={holders} canManage={canManage} />}
      {tab === "display" && (
        <RoleDisplay
          cid={cid}
          role={role}
          roles={roles}
          canManage={canManage}
          name={draft.name}
          color={draft.color}
          position={draft.position}
          mentionable={ranked ? draft.mentionable : undefined}
          onChange={(patch) => setDraft({ ...draft, ...patch })}
          memberCount={holders.length}
          onDeleted={onBack}
        />
      )}

      {dirty && canManage && <SaveBar saving={saving} disabled={!draft.name.trim()} onReset={() => setDraft(seed())} onSave={save} />}
    </div>
  );
}

function SaveBar({ saving, disabled, onReset, onSave }: { saving: boolean; disabled?: boolean; onReset: () => void; onSave: () => void }) {
  return (
    <div className="sticky bottom-4 mt-6 flex items-center gap-3 rounded-box bg-base-300 shadow-lg p-3 pl-5">
      <span className="flex-1 font-medium">Unsaved changes</span>
      <button className="btn btn-ghost" disabled={saving} onClick={onReset}>Reset</button>
      <button className="btn btn-primary" disabled={saving || disabled} onClick={onSave}>
        {saving ? "Saving…" : "Save changes"}
      </button>
    </div>
  );
}

function PermissionEditor({ perms, editable, onChange }: { perms: Set<PermName>; editable: boolean; onChange: (perms: Set<PermName>) => void }) {
  if (!editable) {
    const groups = PERM_GROUPS.map((g) => ({ ...g, perms: g.perms.filter(([p]) => perms.has(p)) })).filter((g) => g.perms.length);
    if (!groups.length) return <p className="text-sm opacity-70">No permissions.</p>;
    return (
      <dl className="space-y-4">
        {groups.map((g) => (
          <div key={g.title}>
            <dt className="text-xs font-semibold uppercase opacity-70 mb-1">{g.title}</dt>
            <dd>{g.perms.map(([, label]) => label).join(", ")}</dd>
          </div>
        ))}
      </dl>
    );
  }

  function toggle(p: PermName) {
    const next = new Set(perms);
    if (next.has(p)) next.delete(p);
    else next.add(p);
    onChange(next);
  }

  return (
    <div className="space-y-6">
      {PERM_GROUPS.map((g) => (
        <section key={g.title}>
          <h3 className="text-xs font-semibold uppercase opacity-70 mb-1">{g.title}</h3>
          <div className="divide-y divide-base-300">
            {g.perms.map(([p, label]) => (
              <label key={p} className="flex items-center gap-3 py-3 cursor-pointer">
                <span className="flex-1">{label}</span>
                <input type="checkbox" className="toggle toggle-primary" checked={perms.has(p)} onChange={() => toggle(p)} />
              </label>
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}

/** Whether any member may @mention the role and notify its holders (CORD-04 §2, §8). */
function MentionableSetting({ value, editable, onChange }: { value: boolean; editable: boolean; onChange?: (value: boolean) => void }) {
  return (
    <label className={`flex items-center gap-3 ${editable ? "cursor-pointer" : ""}`}>
      <span className="flex-1">
        <span className="block font-medium">Anyone can mention this role</span>
        <span className="block text-sm opacity-70">
          Members without Mention everyone can @mention it and notify its holders. Otherwise their mention shows as plain text.
        </span>
      </span>
      <input type="checkbox" className="toggle toggle-primary" checked={value} disabled={!editable}
        onChange={(e) => onChange?.(e.target.checked)} />
    </label>
  );
}

function RoleDisplay({ cid, role, roles, canManage, name, color, position, mentionable, onChange, memberCount, onDeleted }: {
  cid: string; role: Role; roles: Role[]; canManage: boolean; name: string; color: string; position: string;
  /** Undefined for a legacy role, which has no mention setting. */
  mentionable: boolean | undefined;
  onChange: (patch: { name?: string; color?: string; position?: string; mentionable?: boolean }) => void;
  memberCount: number; onDeleted: () => void;
}) {
  const community = useCommunity(cid);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [moving, setMoving] = useState(false);
  const index = roles.findIndex((r) => r.role_id === role.role_id);

  if (!canManage) {
    return (
      <dl className="space-y-4">
        <div><dt className="text-xs font-semibold uppercase opacity-70">Name</dt><dd>{role.name}</dd></div>
        <div><dt className="text-xs font-semibold uppercase opacity-70">Hierarchy</dt><dd>{index + 1} of {roles.length}</dd></div>
        {mentionable !== undefined && <MentionableSetting value={mentionable} editable={false} />}
      </dl>
    );
  }

  // Ranked roles move between their neighbours' keys; the SDK refuses a move above the mover's own authority.
  async function move(direction: -1 | 1) {
    if (!community) return;
    const [before, after] = direction < 0 ? [roles[index - 2], roles[index - 1]] : [roles[index + 1], roles[index + 2]];
    setMoving(true);
    try {
      const rank = rankKeyBetween(before?.rank, after?.rank);
      await community.admin.editRole(role.role_id, { rank });
    } catch (e) {
      toastError(e, "Couldn't move role");
    } finally {
      setMoving(false);
    }
  }

  return (
    <div className="space-y-5">
      <div>
        <label className="label text-xs font-semibold uppercase opacity-70">Name</label>
        <input className="input input-bordered w-full" value={name} onChange={(e) => onChange({ name: e.target.value })} maxLength={64} />
      </div>
      <div>
        <label className="label text-xs font-semibold uppercase opacity-70">Color</label>
        <input className="input input-bordered w-24 p-1" type="color" value={color} onChange={(e) => onChange({ color: e.target.value })} />
      </div>
      <div>
        <label className="label text-xs font-semibold uppercase opacity-70">Hierarchy</label>
        {role.rank !== undefined ? (
          <div className="flex items-center gap-3">
            <span className="flex-1">{index + 1} of {roles.length}</span>
            <button className="btn" disabled={moving || index <= 0} onClick={() => move(-1)}>Move up</button>
            <button className="btn" disabled={moving || index >= roles.length - 1} onClick={() => move(1)}>Move down</button>
          </div>
        ) : (
          <input className="input input-bordered w-32" type="number" min={1} value={position} onChange={(e) => onChange({ position: e.target.value })} />
        )}
      </div>
      {mentionable !== undefined && (
        <MentionableSetting value={mentionable} editable onChange={(value) => onChange({ mentionable: value })} />
      )}
      <div className="flex items-center gap-4 rounded-box border border-error/40 p-4">
        <div className="flex-1">
          <div className="font-semibold">Delete role</div>
          <div className="text-sm opacity-70">Removes it from {plural(memberCount, "member")}.</div>
        </div>
        <button className="btn btn-error btn-outline gap-2" onClick={() => setDeleteOpen(true)}>
          <Trash2 size={16} />
          Delete role
        </button>
      </div>
      {deleteOpen && (
        <ConfirmModal
          title={`Delete ${role.name}?`}
          danger
          confirmLabel="Delete role"
          onClose={() => setDeleteOpen(false)}
          onConfirm={async () => {
            await community?.admin.deleteRole(role.role_id);
            onDeleted();
          }}
          body={<p>{plural(memberCount, "member")} lose its permissions.</p>}
        />
      )}
    </div>
  );
}

function RoleMembers({ cid, role, holders, canManage }: { cid: string; role: Role; holders: string[]; canManage: boolean }) {
  const community = useCommunity(cid);
  const grants = use$(community?.grants$) ?? NO_GRANTS;
  const [addOpen, setAddOpen] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);

  async function setHeld(member: string, held: boolean) {
    if (!community) return;
    setBusy(member);
    try {
      const current = grants.get(member) ?? [];
      const next = held ? [...new Set([...current, role.role_id])] : current.filter((id) => id !== role.role_id);
      await community.admin.grantRoles(member, next);
    } catch (e) {
      toastError(e, held ? "Couldn't add member" : "Couldn't remove member");
    } finally {
      setBusy(null);
    }
  }

  return (
    <>
      {canManage && (
        <button className="btn btn-primary gap-2 mb-4" onClick={() => setAddOpen(true)}>
          <Plus size={18} />
          Add members
        </button>
      )}
      {holders.length === 0 ? (
        <p className="text-sm opacity-70">No one has this role yet.</p>
      ) : (
        <div className="rounded-box border border-base-300 divide-y divide-base-300">
          {holders.map((m) => (
            <div key={m} className="flex items-center gap-3 p-3">
              <UserAvatar pubkey={m} />
              <div className="font-medium min-w-0 flex-1 truncate"><UserName pubkey={m} community={community} /></div>
              {canManage && (
                <GrantButton cid={cid} member={m} roleId={role.role_id}>
                  <button className="btn btn-ghost" disabled={busy !== null} onClick={() => setHeld(m, false)}>
                    {busy === m ? "Removing…" : "Remove"}
                  </button>
                </GrantButton>
              )}
            </div>
          ))}
        </div>
      )}
      {addOpen && (
        <AddMembersModal cid={cid} role={role} holders={holders} busy={busy} onAdd={(m) => setHeld(m, true)} onClose={() => setAddOpen(false)} />
      )}
    </>
  );
}

function AddMembersModal({ cid, role, holders, busy, onAdd, onClose }: {
  cid: string; role: Role; holders: string[]; busy: string | null; onAdd: (member: string) => void; onClose: () => void;
}) {
  const community = useCommunity(cid);
  const { search } = useCommunityUserSearch(community);
  const [query, setQuery] = useState("");
  const owner = community?.material.owner;
  const results = search(query, { exclude: owner ? [owner, ...holders] : holders });

  return (
    <Modal onClose={onClose}>
      <h2 className="text-lg font-bold mb-3">Add to {role.name}</h2>
      <input className="input input-bordered w-full mb-3" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search members" autoFocus />
      <div className="max-h-80 overflow-y-auto rounded-box border border-base-300 divide-y divide-base-300">
        {results.length === 0 ? (
          <p className="p-3 text-sm opacity-70">No matching members.</p>
        ) : (
          results.map((c) => (
            <GrantButton key={c.pubkey} cid={cid} member={c.pubkey} roleId={role.role_id}>
              <button className="w-full flex items-center gap-3 p-3 text-left hover:bg-base-200 min-w-0" disabled={busy !== null} onClick={() => onAdd(c.pubkey)}>
                <UserAvatar pubkey={c.pubkey} />
                <span className="font-medium truncate flex-1">{c.name}</span>
                {busy === c.pubkey ? <span className="loading loading-spinner loading-sm" /> : <Plus size={18} className="opacity-60" />}
              </button>
            </GrantButton>
          ))
        )}
      </div>
      <div className="modal-action">
        <button className="btn" onClick={onClose}>Done</button>
      </div>
    </Modal>
  );
}

/** Renders its child only when the viewer may change this member's hold on the role. */
function GrantButton({ cid, member, roleId, children }: { cid: string; member: string; roleId: string; children: ReactNode }) {
  const community = useCommunity(cid);
  const allowed = use$(() => community && canChangeMemberRole$(community, member, roleId), [community, member, roleId]) ?? false;
  return allowed ? <>{children}</> : null;
}

// ---- @everyone --------------------------------------------------------------

function EveryoneDetail({ cid, onBack }: { cid: string; onBack: () => void }) {
  const community = useCommunity(cid);
  const members = use$(community?.members$) ?? NO_MEMBERS;
  const dissolved = use$(community?.dissolved$) ?? false;
  const canManage = (use$(() => community?.can$(PERM.MANAGE_ROLES), [community]) ?? false) && !dissolved;
  const permissions = use$(
    () => community?.view$.pipe(map((v) => v.state.everyone?.permissions), distinctUntilChanged()),
    [community],
  );
  const [draft, setDraft] = useState(() => permSet(permissions));
  const [saving, setSaving] = useState(false);
  const dirty = permBits(draft) !== permBits(permSet(permissions));

  useEffect(() => {
    if (!dirty) setDraft(permSet(permissions));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [permissions]);

  async function save() {
    setSaving(true);
    try {
      await community?.admin.setEveryonePermissions(BigInt(permBits(draft)));
      toastSuccess("Defaults saved");
    } catch (e) {
      toastError(e, "Couldn't save defaults");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className={dirty ? "pb-20" : ""}>
      <DetailHeader onBack={onBack} title="@everyone" subtitle={`Defaults for all ${plural(members.size, "member")}`} dot={0} />
      <PermissionEditor perms={draft} editable={canManage} onChange={setDraft} />
      {dirty && canManage && <SaveBar saving={saving} onReset={() => setDraft(permSet(permissions))} onSave={save} />}
    </div>
  );
}
