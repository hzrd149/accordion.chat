import { useState } from "react";
import type { ChannelView, EditChannelChanges } from "@applesauce/concord";
import type { CategoryDocument } from "@applesauce/concord/helpers";
import { use$ } from "applesauce-react/hooks";
import { ExternalLink, Trash2 } from "lucide-react";
import { useNavigate } from "react-router";
import { useCommunity } from "../../hooks/use-community";
import { ConfirmModal } from "../../components/modals";
import { toastError, toastSuccess } from "../../services/toasts";
import { ChannelAccess } from "./ChannelAccess";
import { PermissionOverrides } from "./PermissionOverrides";
import { TOPIC_MAX_BYTES, channelLabel, channelSlug, isForum, utf8Length } from "./shared";

type Tab = "general" | "access" | "permissions";

const NO_CATEGORIES: readonly CategoryDocument[] = [];

/** The expanded editor under one channel row in the manager. */
export function ChannelEditor({ cid, channel, editable, canManageRoles, category, onCategoryChange }: {
  cid: string;
  channel: ChannelView;
  /** The channel's category in the manager's unsaved layout ("" for none). */
  category: string;
  /** Re-files the channel in the manager's layout draft; saved with the channel order. */
  onCategoryChange: (category: string) => void;
  /** False for a Roles v2 private channel whose key we don't hold: its metadata is sealed. */
  editable: boolean;
  canManageRoles: boolean;
}) {
  const community = useCommunity(cid);
  const categories = use$(community?.categories$) ?? NO_CATEGORIES;
  const rolesV2 = use$(community?.rolesV2$) ?? false;
  const channelSync = use$(community?.channelSync$);
  const navigate = useNavigate();
  const [tab, setTab] = useState<Tab>("general");
  const tabs: { id: Tab; label: string }[] = [
    { id: "general", label: "General" },
    { id: "access", label: "Access" },
    ...(rolesV2 ? [{ id: "permissions" as const, label: "Permissions" }] : []),
  ];

  return (
    <div className="px-3 pb-4 pt-1">
      <div role="tablist" className="tabs tabs-border mb-4">
        {tabs.map((t) => (
          <button key={t.id} role="tab" className={`tab ${tab === t.id ? "tab-active" : ""}`} onClick={() => setTab(t.id)}>{t.label}</button>
        ))}
        {channel.accessible && (
          <button className="btn btn-ghost btn-xs ml-auto self-center gap-1" onClick={() => navigate(`/c/${cid}/${channel.channel_id}`)}>
            Open <ExternalLink size={12} />
          </button>
        )}
      </div>
      {tab === "general" && (
        <GeneralTab key={channel.channel_id} cid={cid} channel={channel} editable={editable}
          categories={categories} category={category} onCategoryChange={onCategoryChange} />
      )}
      {tab === "access" && <ChannelAccess cid={cid} channel={channel} rolesV2={rolesV2} canManage />}
      {tab === "permissions" && (
        <PermissionsTab cid={cid} channel={channel} editable={editable} canManageRoles={canManageRoles}
          syncedTo={channelSync?.get(channel.channel_id)}
          categoryName={(id) => categories.find((c) => c.id === id)?.name} />
      )}
    </div>
  );
}

function GeneralTab({ cid, channel, editable, categories, category, onCategoryChange }: {
  cid: string;
  channel: ChannelView;
  editable: boolean;
  categories: readonly CategoryDocument[];
  category: string;
  onCategoryChange: (category: string) => void;
}) {
  const community = useCommunity(cid);
  const initial = {
    name: channel.name,
    topic: channel.topic ?? "",
    view: isForum(channel) ? "forum" : "chat",
  };
  const [name, setName] = useState(initial.name);
  const [topic, setTopic] = useState(initial.topic);
  const [view, setView] = useState(initial.view);
  const savedCategory = categories.some((c) => c.id === channel.category) ? channel.category! : "";
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const slug = channelSlug(name);
  const topicBytes = utf8Length(topic.trim());
  const dirty = slug !== initial.name || topic.trim() !== initial.topic || view !== initial.view;
  const valid = slug.length > 0 && utf8Length(slug) <= 64 && topicBytes <= TOPIC_MAX_BYTES;

  async function save() {
    if (!community) return;
    const changes: EditChannelChanges = {};
    if (slug !== initial.name) changes.name = slug;
    if (topic.trim() !== initial.topic) changes.topic = topic.trim() || null;
    if (view !== initial.view) changes.view = view;
    setBusy(true);
    try {
      await community.admin.editChannel(channel.channel_id, changes);
      toastSuccess("Channel updated");
    } catch (e) {
      toastError(e, "Couldn't update channel");
    } finally {
      setBusy(false);
    }
  }

  function reset() {
    setName(initial.name);
    setTopic(initial.topic);
    setView(initial.view);
  }

  return (
    <div>
      {!editable && (
        <div className="alert alert-warning text-sm mb-4">
          This private channel's details are encrypted with a key you don't hold, so you can't edit them. You can still delete it.
        </div>
      )}
      <fieldset disabled={!editable || busy} className="contents">
        <label className="label text-xs font-semibold uppercase opacity-70" htmlFor={`name-${channel.channel_id}`}>Name</label>
        <input id={`name-${channel.channel_id}`} className="input input-bordered w-full mb-1" value={name} maxLength={64} onChange={(e) => setName(e.target.value)} />
        {slug !== name && slug && <p className="text-xs opacity-60 mb-3">Will be saved as <code>#{slug}</code></p>}
        {slug === name && <div className="mb-3" />}

        <label className="label text-xs font-semibold uppercase opacity-70" htmlFor={`topic-${channel.channel_id}`}>Topic</label>
        <textarea id={`topic-${channel.channel_id}`} className="textarea textarea-bordered w-full" rows={2} value={topic}
          placeholder="Tell people what this channel is for" onChange={(e) => setTopic(e.target.value)} />
        <p className={`text-xs mb-3 text-right ${topicBytes > TOPIC_MAX_BYTES ? "text-error" : "opacity-50"}`}>{topicBytes}/{TOPIC_MAX_BYTES}</p>

        <div className="grid grid-cols-2 gap-3 mb-4 max-sm:grid-cols-1">
          <div>
            <label className="label text-xs font-semibold uppercase opacity-70" htmlFor={`view-${channel.channel_id}`}>Layout</label>
            <select id={`view-${channel.channel_id}`} className="select select-bordered w-full" value={view} onChange={(e) => setView(e.target.value)}>
              <option value="chat">Chat</option>
              <option value="forum">Forum (titled posts)</option>
            </select>
          </div>
          {categories.length > 0 && (
            <div>
              <label className="label text-xs font-semibold uppercase opacity-70" htmlFor={`cat-${channel.channel_id}`}>Category</label>
              <select id={`cat-${channel.channel_id}`} className="select select-bordered w-full" value={category} onChange={(e) => onCategoryChange(e.target.value)}>
                <option value="">No category</option>
                {categories.map((c) => <option key={c.id} value={c.id}>{c.name || "Unnamed category"}</option>)}
              </select>
              {category !== savedCategory && (
                <p className="text-xs opacity-60 mt-1">Saved with the channel order below.</p>
              )}
            </div>
          )}
        </div>

        <div className="flex gap-2 justify-end">
          {dirty && <button className="btn btn-ghost btn-sm" onClick={reset}>Reset</button>}
          <button className="btn btn-primary btn-sm" disabled={!dirty || !valid} onClick={() => void save()}>Save changes</button>
        </div>
      </fieldset>

      <div className="mt-6 p-3 rounded-box border border-error/40 flex items-center gap-3 max-sm:flex-wrap">
        <div className="flex-1 text-sm">
          <div className="font-semibold">Delete channel</div>
          <div className="opacity-70">Removes it for everyone. This can't be undone.</div>
        </div>
        <button className="btn btn-error btn-sm" onClick={() => setConfirmDelete(true)}><Trash2 size={14} /> Delete</button>
      </div>
      {confirmDelete && (
        <ConfirmModal
          title={`Delete #${channelLabel(channel)}`}
          danger
          confirmLabel="Delete channel"
          onClose={() => setConfirmDelete(false)}
          onConfirm={async () => {
            await community?.admin.deleteChannel(channel.channel_id);
          }}
          body={<p>
            Delete <strong>#{channelLabel(channel)}</strong> for everyone. Its message history stops
            syncing and the channel disappears from the sidebar. This cannot be undone.
          </p>}
        />
      )}
    </div>
  );
}

function PermissionsTab({ cid, channel, editable, canManageRoles, syncedTo, categoryName }: {
  cid: string;
  channel: ChannelView;
  editable: boolean;
  canManageRoles: boolean;
  syncedTo?: string;
  categoryName: (id: string) => string | undefined;
}) {
  const community = useCommunity(cid);
  const [busy, setBusy] = useState(false);
  const category = channel.category;
  const syncedName = syncedTo ? categoryName(syncedTo) : undefined;
  const canEdit = canManageRoles && editable;

  async function setSync(target: string | undefined) {
    if (!community) return;
    setBusy(true);
    try {
      await community.admin.setChannelSync(channel.channel_id, target);
    } catch (e) {
      toastError(e, "Couldn't change permission sync");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div>
      <p className="text-sm opacity-70 leading-relaxed mb-3">
        Fine-tune what people can do here, on top of their community roles.
        {!canManageRoles && " You need the Manage Roles permission to change these."}
      </p>
      {syncedTo ? (
        <div className="flex items-center gap-3 p-3 rounded-box bg-base-200 mb-4 text-sm max-sm:flex-wrap">
          <div className="flex-1">
            Synced with the <strong>{syncedName ?? "deleted"}</strong> category. Changes below apply to every channel synced with it.
          </div>
          {canEdit && <button className="btn btn-sm btn-ghost bg-base-100" disabled={busy} onClick={() => void setSync(undefined)}>Use own permissions</button>}
        </div>
      ) : category && categoryName(category) && canEdit ? (
        <div className="flex items-center gap-3 p-3 rounded-box bg-base-200 mb-4 text-sm max-sm:flex-wrap">
          <div className="flex-1">This channel has its own permissions.</div>
          <button className="btn btn-sm btn-ghost bg-base-100" disabled={busy} onClick={() => void setSync(category)}>
            Sync with {categoryName(category)}
          </button>
        </div>
      ) : null}
      <PermissionOverrides cid={cid} scope={syncedTo ?? channel.channel_id} canEdit={canEdit} />
    </div>
  );
}
