import { useState } from "react";
import type { ChannelView } from "@applesauce/concord";
import type { CategoryDocument } from "@applesauce/concord/helpers";
import { PERM } from "@applesauce/concord";
import { ChevronDown, ChevronRight, ChevronUp, FolderPlus, KeyRound, Plus, Search, Trash2 } from "lucide-react";
import { use$ } from "applesauce-react/hooks";
import { useCommunity } from "../../hooks/use-community";
import {
  UNCATEGORIZED, arrangeLayout, groupKey, isLayoutClean, planLayout, type LayoutDraft,
} from "../../helpers/channel-layout-draft";
import { CreateChannelModal, ConfirmModal } from "../../components/modals";
import { toastError, toastSuccess } from "../../services/toasts";
import { ChannelEditor } from "./ChannelEditor";
import { PermissionOverrides } from "./PermissionOverrides";
import { NO_CHANNEL_VIEWS, channelLabel, isForum } from "./shared";
import { ChannelIcon } from "./ChannelIcon";

const NO_CATEGORIES: readonly CategoryDocument[] = [];

/**
 * The Channels page for members with Manage Channels: every channel grouped by
 * category in display order, with inline editing (name, topic, layout, category),
 * access, permission overrides, reordering, and category management. Reordering
 * and moving channels between categories are drafted locally and written only
 * when the admin saves them from the unsaved-changes bar. Categories,
 * overrides, sync and privacy conversion need Roles v2; legacy communities get
 * the rest.
 */
export function ChannelManager({ cid }: { cid: string }) {
  const community = useCommunity(cid);
  const channels = use$(community?.channelViews$) ?? NO_CHANNEL_VIEWS;
  const categories = use$(community?.categories$) ?? NO_CATEGORIES;
  const rolesV2 = use$(community?.rolesV2$) ?? false;
  const canManageRoles = use$(() => community?.can$(PERM.MANAGE_ROLES), [community]) ?? false;
  const [expanded, setExpanded] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [createIn, setCreateIn] = useState<string | null | undefined>(undefined);
  const [newCategory, setNewCategory] = useState<string | null>(null);
  const [draft, setDraft] = useState<LayoutDraft>({});

  // A Roles v2 private channel without its key has sealed metadata: the SDK
  // leaves it out of every move, so it stays wherever it sorts.
  const editable = (c: ChannelView) => !(rolesV2 && c.private && !c.accessible);
  const layout = arrangeLayout(channels, categories, draft);
  const dirty = !isLayoutClean(channels, categories, draft);

  const needle = query.trim().toLowerCase();
  const filtering = needle.length > 0;
  const matches = (c: ChannelView) => channelLabel(c).toLowerCase().includes(needle) || !!c.topic?.toLowerCase().includes(needle);
  const groups = layout.groups
    .map((g) => (filtering ? { ...g, channels: g.channels.filter(matches) } : g))
    .filter((g) => (rolesV2 && !filtering) || g.channels.length > 0);
  const visibleCount = groups.reduce((n, g) => n + g.channels.length, 0);
  const draftCategory = (id: string) => layout.groups.find((g) => g.channels.some((c) => c.channel_id === id))?.category?.id ?? UNCATEGORIZED;

  function moveChannel(key: string, list: ChannelView[], index: number, delta: number) {
    const ids = list.map((c) => c.channel_id);
    [ids[index], ids[index + delta]] = [ids[index + delta], ids[index]];
    setDraft((d) => ({ ...d, order: { ...d.order, [key]: ids } }));
  }

  function moveCategory(index: number, delta: number) {
    const ids = layout.categories.map((c) => c.id);
    [ids[index], ids[index + delta]] = [ids[index + delta], ids[index]];
    setDraft((d) => ({ ...d, categories: ids }));
  }

  /** Re-file a channel at the end of another category (from its General tab). */
  function setChannelCategory(id: string, category: string) {
    const target = layout.groups.find((g) => groupKey(g) === category);
    const ids = [...(target?.channels ?? []).map((c) => c.channel_id).filter((c) => c !== id), id];
    setDraft((d) => ({ ...d, channelCategory: { ...d.channelCategory, [id]: category }, order: { ...d.order, [category]: ids } }));
  }

  async function saveLayout() {
    if (!community) return;
    setBusy(true);
    try {
      const plan = planLayout(channels, categories, draft, editable);
      for (const c of plan.categories) await community.admin.editCategory(c.id, { position: c.position });
      for (const { id, ...changes } of plan.channels) await community.admin.editChannel(id, changes);
      setDraft({});
      toastSuccess("Channel layout saved");
    } catch (e) {
      // Whatever was written already shows as saved; the draft keeps the rest.
      toastError(e, "Couldn't save the channel layout");
    } finally {
      setBusy(false);
    }
  }

  async function createCategory(name: string) {
    if (!community) return;
    try {
      await community.admin.createCategory(name);
      setNewCategory(null);
    } catch (e) {
      toastError(e, "Couldn't create category");
    }
  }

  return (
    <>
      <div className="flex items-start gap-3 mb-1 flex-wrap">
        <h2 className="text-2xl font-bold flex-1">Channels</h2>
        {rolesV2 && (
          <button className="btn btn-sm btn-ghost bg-base-200" onClick={() => setNewCategory("")}>
            <FolderPlus size={16} /> New category
          </button>
        )}
        <button className="btn btn-sm btn-primary" onClick={() => setCreateIn(null)}>
          <Plus size={16} /> New channel
        </button>
      </div>
      <p className="text-sm opacity-70 leading-relaxed mb-5">
        Organize, rename and describe channels, choose who can read them, and fine-tune what people can do in each.
        {!rolesV2 && " Categories and per-channel permissions become available once the owner upgrades this community's roles."}
      </p>

      {newCategory !== null && (
        <div className="flex gap-2 mb-4 p-3 rounded-box bg-base-200">
          <input className="input input-bordered input-sm flex-1" autoFocus maxLength={64} placeholder="Category name"
            value={newCategory} onChange={(e) => setNewCategory(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter" && newCategory.trim()) void createCategory(newCategory.trim()); if (e.key === "Escape") setNewCategory(null); }} />
          <button className="btn btn-sm btn-ghost" onClick={() => setNewCategory(null)}>Cancel</button>
          <button className="btn btn-sm btn-primary" disabled={!newCategory.trim()} onClick={() => void createCategory(newCategory.trim())}>Create</button>
        </div>
      )}

      {channels.length > 4 && (
        <label className="input input-bordered input-sm w-full mb-4 flex items-center gap-2">
          <Search size={14} className="opacity-60" />
          <input className="grow" placeholder="Filter channels" value={query} onChange={(e) => setQuery(e.target.value)} />
        </label>
      )}

      {channels.length === 0 && (
        <div className="text-center p-8 rounded-box border border-dashed border-base-300">
          <p className="text-sm opacity-70 mb-3">No channels yet. Create the first one to get the conversation going.</p>
          <button className="btn btn-primary btn-sm" onClick={() => setCreateIn(null)}><Plus size={16} /> New channel</button>
        </div>
      )}
      {filtering && visibleCount === 0 && <p className="text-sm opacity-70">No channels match “{query.trim()}”.</p>}

      {groups.map((group) => {
        const key = groupKey(group);
        const catIndex = group.category ? layout.categories.findIndex((c) => c.id === key) : -1;
        return (
          <section key={key || "uncategorized"} className="mb-5">
            {group.category ? (
              <CategoryHeader
                cid={cid}
                category={group.category}
                expanded={expanded === `cat:${group.category.id}`}
                onToggle={() => setExpanded(expanded === `cat:${group.category!.id}` ? null : `cat:${group.category!.id}`)}
                canUp={!filtering && !busy && catIndex > 0}
                canDown={!filtering && !busy && catIndex < layout.categories.length - 1}
                onMove={(delta) => moveCategory(catIndex, delta)}
                onCreateChannel={() => setCreateIn(group.category!.id)}
                canManageRoles={canManageRoles}
              />
            ) : groups.length > 1 && group.channels.length > 0 ? (
              <h3 className="text-[11px] uppercase tracking-wide opacity-60 font-semibold mb-1.5 px-1">No category</h3>
            ) : null}
            <div className="rounded-box border border-base-300 divide-y divide-base-300 empty:hidden">
              {group.channels.map((ch, i) => (
                <div key={ch.channel_id}>
                  <ChannelRow
                    channel={ch}
                    expanded={expanded === ch.channel_id}
                    editable={editable(ch)}
                    canUp={!filtering && !busy && i > 0}
                    canDown={!filtering && !busy && i < group.channels.length - 1}
                    onMove={(delta) => moveChannel(key, group.channels, i, delta)}
                    onToggle={() => setExpanded(expanded === ch.channel_id ? null : ch.channel_id)}
                  />
                  {expanded === ch.channel_id && (
                    <ChannelEditor cid={cid} channel={ch} editable={editable(ch)} canManageRoles={canManageRoles}
                      category={draftCategory(ch.channel_id)} onCategoryChange={(next) => setChannelCategory(ch.channel_id, next)} />
                  )}
                </div>
              ))}
            </div>
            {group.category && group.channels.length === 0 && (
              <p className="text-xs opacity-60 px-1">Empty. Move channels here from their General tab, or create one with +.</p>
            )}
          </section>
        );
      })}

      {dirty && (
        <div role="status" className="sticky bottom-4 z-10 mt-2 flex items-center gap-3 p-3 rounded-box bg-base-300 shadow-lg max-sm:flex-wrap">
          <div className="flex-1 text-sm min-w-0">
            <div className="font-semibold">Unsaved changes to the channel order</div>
            <div className="opacity-70">Moves and category changes aren't visible to anyone until you save them.</div>
          </div>
          <button className="btn btn-sm btn-ghost" disabled={busy} onClick={() => setDraft({})}>Discard</button>
          <button className="btn btn-sm btn-primary" disabled={busy} onClick={() => void saveLayout()}>
            {busy && <span className="loading loading-spinner loading-xs" />} Save changes
          </button>
        </div>
      )}

      {createIn !== undefined && (
        <CreateChannelModal cid={cid} category={createIn ?? undefined} onClose={() => setCreateIn(undefined)} />
      )}
    </>
  );
}

function ChannelRow({ channel, expanded, editable, canUp, canDown, onMove, onToggle }: {
  channel: ChannelView;
  expanded: boolean;
  editable: boolean;
  canUp: boolean;
  canDown: boolean;
  onMove: (delta: number) => void;
  onToggle: () => void;
}) {
  const topic = channel.topic;
  return (
    <div className={`flex items-center gap-1 pr-2 ${expanded ? "bg-base-200" : "hover:bg-base-200/60"}`}>
      <button className="flex items-center gap-2.5 flex-1 min-w-0 text-left px-3 py-2.5" onClick={onToggle} aria-expanded={expanded}>
        <span className="opacity-60 shrink-0"><ChannelIcon channel={channel} /></span>
        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-1.5 flex-wrap">
            <span className="font-medium truncate">{channelLabel(channel)}</span>
            {isForum(channel) && <span className="badge badge-ghost badge-xs">Forum</span>}
            {channel.private && <span className="badge badge-ghost badge-xs">Private</span>}
            {!channel.accessible && <span className="badge badge-warning badge-xs gap-0.5"><KeyRound size={9} />No key</span>}
          </span>
          {topic && <span className="block text-xs opacity-60 truncate">{topic}</span>}
        </span>
        {expanded ? <ChevronDown size={16} className="opacity-50 shrink-0" /> : <ChevronRight size={16} className="opacity-50 shrink-0" />}
      </button>
      <MoveButtons canUp={canUp && editable} canDown={canDown && editable} onMove={onMove} label={channelLabel(channel)} />
    </div>
  );
}

function MoveButtons({ canUp, canDown, onMove, label }: { canUp: boolean; canDown: boolean; onMove: (delta: number) => void; label: string }) {
  return (
    <div className="flex flex-col shrink-0">
      <button className="btn btn-ghost btn-xs h-5 min-h-5 px-1" disabled={!canUp} title={`Move ${label} up`} aria-label={`Move ${label} up`} onClick={() => onMove(-1)}><ChevronUp size={14} /></button>
      <button className="btn btn-ghost btn-xs h-5 min-h-5 px-1" disabled={!canDown} title={`Move ${label} down`} aria-label={`Move ${label} down`} onClick={() => onMove(1)}><ChevronDown size={14} /></button>
    </div>
  );
}

function CategoryHeader({ cid, category, expanded, onToggle, canUp, canDown, onMove, onCreateChannel, canManageRoles }: {
  cid: string;
  category: CategoryDocument;
  expanded: boolean;
  onToggle: () => void;
  canUp: boolean;
  canDown: boolean;
  onMove: (delta: number) => void;
  onCreateChannel: () => void;
  canManageRoles: boolean;
}) {
  const community = useCommunity(cid);
  const label = category.name || "Unnamed category";
  const [name, setName] = useState(category.name ?? "");
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  async function rename() {
    if (!community) return;
    setBusy(true);
    try {
      await community.admin.editCategory(category.id, { name: name.trim() });
    } catch (e) {
      toastError(e, "Couldn't rename category");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mb-1.5">
      <div className="flex items-center gap-1 px-1">
        <button className="flex items-center gap-1 flex-1 min-w-0 text-left text-[11px] uppercase tracking-wide font-semibold opacity-70 hover:opacity-100 py-1"
          onClick={onToggle} aria-expanded={expanded} title="Category settings">
          {expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
          <span className="truncate">{label}</span>
        </button>
        <button className="btn btn-ghost btn-xs btn-circle" title={`Create a channel in ${label}`} onClick={onCreateChannel}><Plus size={14} /></button>
        <MoveButtons canUp={canUp} canDown={canDown} onMove={onMove} label={label} />
      </div>
      {expanded && (
        <div className="rounded-box bg-base-200 p-3 mb-2">
          <label className="label text-xs font-semibold uppercase opacity-70" htmlFor={`catname-${category.id}`}>Category name</label>
          <div className="flex gap-2 mb-4">
            <input id={`catname-${category.id}`} className="input input-bordered input-sm flex-1" maxLength={64} value={name} onChange={(e) => setName(e.target.value)} />
            <button className="btn btn-sm btn-primary" disabled={busy || !name.trim() || name.trim() === category.name} onClick={() => void rename()}>Rename</button>
          </div>
          <h4 className="text-xs uppercase tracking-wide opacity-70 font-semibold mb-1">Category permissions</h4>
          <p className="text-xs opacity-60 mb-2">Channels synced with this category use these rules.</p>
          <PermissionOverrides cid={cid} scope={category.id} canEdit={canManageRoles} />
          <div className="flex justify-end mt-4">
            <button className="btn btn-error btn-sm btn-outline" onClick={() => setConfirmDelete(true)}><Trash2 size={14} /> Delete category</button>
          </div>
        </div>
      )}
      {confirmDelete && (
        <ConfirmModal
          title={`Delete ${label}`}
          danger
          confirmLabel="Delete category"
          onClose={() => setConfirmDelete(false)}
          onConfirm={async () => { await community?.admin.deleteCategory(category.id); }}
          body={<p>The category is removed from the channel list. Its channels aren't deleted; they move to “No category”.</p>}
        />
      )}
    </div>
  );
}
