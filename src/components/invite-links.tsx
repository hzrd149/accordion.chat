import { useEffect, useState } from "react";
import { ArrowLeft, Check, Copy, Lock, Plus, Settings2 } from "lucide-react";
import { use$ } from "applesauce-react/hooks";
import { unixNow } from "applesauce-core/helpers";
import { PERM } from "@applesauce/concord";
import type { ChannelView, ConcordInviteLink } from "@applesauce/concord";
import { useConcord } from "../hooks/use-concord";
import { useCommunity } from "../hooks/use-community";
import { INVITE_HOST_PRESETS, inviteHost$, inviteHostBase, rehostInviteUrl, setInviteHost } from "../services/invite-host";
import { Modal } from "./modals";

const NO_INVITES: ConcordInviteLink[] = [];
const NO_CHANNELS: ChannelView[] = [];

export type ExpiryKey = "never" | "1h" | "12h" | "1d" | "7d" | "30d" | "custom";

/** `seconds` is the lifetime added to now; `undefined` mints a link that never expires. */
// Seconds, not milliseconds: CORD-05 `expires_at` is a unix *second* stamp at
// every site, and the package treats `CreateInviteOptions.expiresAt` the same.
export const EXPIRY_OPTIONS: { key: ExpiryKey; label: string; seconds?: number }[] = [
  { key: "never", label: "Never" },
  { key: "1h", label: "1 hour", seconds: 3_600 },
  { key: "12h", label: "12 hours", seconds: 12 * 3_600 },
  { key: "1d", label: "1 day", seconds: 86_400 },
  { key: "7d", label: "7 days", seconds: 7 * 86_400 },
  { key: "30d", label: "30 days", seconds: 30 * 86_400 },
  { key: "custom", label: "Custom date…" },
];

/** Settings to prefill the create form with, e.g. when duplicating a link. */
export interface InviteDraft {
  label?: string;
  channels?: string[];
  /** Lifetime in seconds, matched to a preset or turned into a custom date. */
  lifetime?: number;
}

/** A `datetime-local` value (local time, minute precision) for unix seconds. */
function toLocalInput(seconds: number): string {
  const d = new Date(seconds * 1000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function initialExpiry(lifetime: number | undefined): { key: ExpiryKey; custom: string } {
  const fallback = toLocalInput(unixNow() + 7 * 86_400);
  if (!lifetime) return { key: "never", custom: fallback };
  const preset = EXPIRY_OPTIONS.find((o) => o.seconds === lifetime);
  if (preset) return { key: preset.key, custom: fallback };
  return { key: "custom", custom: toLocalInput(unixNow() + lifetime) };
}

/**
 * Mints one invite link. Publishes the bundle, registers the link into the
 * community (marking it link-joinable) and saves it to the private Invite List.
 */
export function CreateInviteForm({
  cid,
  channels,
  initial,
  onBack,
  onCreated,
}: {
  cid: string;
  channels: ChannelView[];
  initial?: InviteDraft;
  onBack: () => void;
  onCreated: (invite: ConcordInviteLink) => void;
}) {
  const client = useConcord();
  const hostId = use$(inviteHost$);
  // Only channels we hold a key for can be granted — the package throws on an id
  // that isn't in our material, and we couldn't hand over a key we don't have.
  // `accessible` is the package's own key-presence flag, and it re-emits on a key
  // grant alone, so a channel we were just given shows up here without waiting
  // for an unrelated control-plane fold.
  const grantable = channels.filter((c) => c.private && c.accessible);
  const [label, setLabel] = useState(initial?.label ?? "");
  const [{ key: expiry, custom }, setExpiryState] = useState(() => initialExpiry(initial?.lifetime));
  const [granted, setGranted] = useState<string[]>(() =>
    (initial?.channels ?? []).filter((id) => grantable.some((c) => c.channel_id === id)),
  );
  // Captured once, keeping render pure; only a hint for the date picker.
  const [minDate] = useState(() => toLocalInput(unixNow()));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const dropped = (initial?.channels?.length ?? 0) - granted.length;

  function toggleChannel(id: string) {
    setGranted((g) => (g.includes(id) ? g.filter((x) => x !== id) : [...g, id]));
  }

  function resolveExpiry(): number | undefined | Error {
    if (expiry === "custom") {
      const ms = new Date(custom).getTime();
      if (!custom || Number.isNaN(ms)) return new Error("Pick an expiry date.");
      const at = Math.floor(ms / 1000);
      if (at <= unixNow() + 60) return new Error("The expiry date must be in the future.");
      return at;
    }
    const ttl = EXPIRY_OPTIONS.find((o) => o.key === expiry)?.seconds;
    return ttl ? unixNow() + ttl : undefined;
  }

  async function create() {
    const expiresAt = resolveExpiry();
    if (expiresAt instanceof Error) {
      setError(expiresAt.message);
      return;
    }
    setBusy(true);
    setError("");
    try {
      const invite = await client.invites.create(cid, {
        base: inviteHostBase(hostId),
        label: label.trim() || undefined,
        expiresAt,
        // Omitted when empty: a link grants no private channels unless asked.
        channels: granted.length ? granted : undefined,
      });
      onCreated(invite);
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  }

  return (
    <>
      <div className="flex items-center gap-2 mb-5">
        <button className="btn btn-ghost btn-square -ml-2" aria-label="Back" disabled={busy} onClick={onBack}>
          <ArrowLeft size={18} />
        </button>
        <h2 className="text-lg font-bold">New invite</h2>
      </div>
      {error && <div className="alert alert-error text-sm mb-3">{error}</div>}

      <div className="mb-4">
        <label className="label text-xs font-semibold uppercase opacity-70" htmlFor="invite-label">
          Label (optional)
        </label>
        <input
          id="invite-label"
          className="input input-bordered w-full"
          value={label}
          onChange={(e) => setLabel(e.target.value)}
          placeholder="Reddit, Twitter…"
          maxLength={64}
          autoFocus
        />
        <p className="text-xs opacity-60 mt-1">People who join through this link can see the label.</p>
      </div>

      <div className="mb-4">
        <label className="label text-xs font-semibold uppercase opacity-70" htmlFor="invite-host">
          Opens in
        </label>
        <InviteHostSelect id="invite-host" value={hostId} className="w-full" />
      </div>

      <div className="mb-4">
        <label className="label text-xs font-semibold uppercase opacity-70" htmlFor="invite-expiry">
          Expires after
        </label>
        <select
          id="invite-expiry"
          className="select select-bordered w-full"
          value={expiry}
          onChange={(e) => setExpiryState((s) => ({ ...s, key: e.target.value as ExpiryKey }))}
        >
          {EXPIRY_OPTIONS.map((o) => (
            <option key={o.key} value={o.key}>
              {o.label}
            </option>
          ))}
        </select>
        {expiry === "custom" && (
          <input
            type="datetime-local"
            aria-label="Expiry date"
            className="input input-bordered w-full mt-2"
            value={custom}
            min={minDate}
            onChange={(e) => setExpiryState((s) => ({ ...s, custom: e.target.value }))}
          />
        )}
      </div>

      {grantable.length > 0 && (
        <div className="mb-2">
          <div className="flex items-center">
            <span className="label text-xs font-semibold uppercase opacity-70 flex-1">Private channels to include</span>
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() => setGranted(granted.length === grantable.length ? [] : grantable.map((c) => c.channel_id))}
            >
              {granted.length === grantable.length ? "Clear all" : "Select all"}
            </button>
          </div>
          <p className="text-xs opacity-60 mb-1">Link holders can read their full history.</p>
          {grantable.map((c) => (
            <label
              key={c.channel_id}
              className="flex items-center gap-2.5 py-1.5 px-2 -mx-2 rounded-lg cursor-pointer hover:bg-base-200"
              htmlFor={`grant-${c.channel_id}`}
            >
              <input
                id={`grant-${c.channel_id}`}
                type="checkbox"
                className="checkbox"
                checked={granted.includes(c.channel_id)}
                onChange={() => toggleChannel(c.channel_id)}
              />
              <Lock size={14} className="opacity-60" />
              <span className="text-sm">{c.name}</span>
            </label>
          ))}
        </div>
      )}
      {dropped > 0 && (
        <p className="text-xs text-warning mb-2">
          {plural(dropped, "private channel")} from the original link can't be included because you don't hold its key.
        </p>
      )}

      <div className="modal-action">
        <button className="btn btn-ghost" disabled={busy} onClick={onBack}>
          Cancel
        </button>
        <button className="btn btn-primary" onClick={create} disabled={busy}>
          {busy ? "Creating…" : "Create invite"}
        </button>
      </div>
    </>
  );
}

/** Which Concord client the shown/copied links open in. "This app" covers the
 *  Accordion preset when we're already running on accordion.chat. */
export function InviteHostSelect({ value, id, className = "w-auto" }: { value: string; id?: string; className?: string }) {
  const presets = INVITE_HOST_PRESETS.filter((p) => !p.base || p.base !== inviteHostBase("this"));
  return (
    <select
      id={id}
      className={`select ${className}`}
      aria-label="Open links in"
      value={presets.some((p) => p.id === value) ? value : "this"}
      onChange={(e) => setInviteHost(e.target.value)}
    >
      {presets.map((p) => (
        <option key={p.id} value={p.id}>
          {p.base ? `${p.label} · ${new URL(p.base).host}` : "This app"}
        </option>
      ))}
    </select>
  );
}

/** Copy-to-clipboard with a short-lived "copied" marker per key. */
export function useCopy(): [copied: string | null, copy: (text: string, key: string) => Promise<void>] {
  const [copied, setCopied] = useState<string | null>(null);
  useEffect(() => {
    if (!copied) return;
    const id = setTimeout(() => setCopied(null), 1500);
    return () => clearTimeout(id);
  }, [copied]);
  return [
    copied,
    async (text, key) => {
      await navigator.clipboard.writeText(text);
      setCopied(key);
    },
  ];
}

/**
 * Quick invite sharing for one community. The user's links live in their
 * private CORD-05 Invite List (kind 13303), which the client's invite manager
 * owns — so links minted on another device show up here too, and revoking one
 * both tombstones the bundle and unregisters it from the community.
 *
 * Opens on the list of live links; the header's "New invite" button swaps the
 * whole modal over to the create form, which returns to the list once minted.
 * Revoking, QR codes and the rest of management live on the community settings
 * Invites page (`onManage`).
 */
export function InviteModal({ cid, onClose, onManage }: { cid: string; onClose: () => void; onManage?: () => void }) {
  const client = useConcord();
  const community = useCommunity(cid);
  const live = use$(client.invites.live$) ?? NO_INVITES;
  const invites = live.filter((i) => i.communityId === cid);
  const canCreate = use$(() => community?.can$(PERM.CREATE_INVITE), [community]) ?? false;
  const registered = use$(community?.inviteLinks$);
  const allChannels = use$(community?.channelViews$) ?? NO_CHANNELS;
  const channelNames = new Map(allChannels.map((c) => [c.channel_id, c.name]));
  const hostId = use$(inviteHost$);
  const hostBase = inviteHostBase(hostId);
  const [view, setView] = useState<"list" | "create">("list");
  const [copied, copy] = useCopy();
  // Captured once: the expiry countdowns are rendered against a fixed "now" so
  // render stays pure (see ExpiryText). Unix seconds, to match `expiresAt`.
  const [now] = useState(() => unixNow());

  // Links registered in the community by other members: we only see their
  // link_signer coordinates (no URL or token), and can't revoke them.
  const mine = new Set(invites.map((i) => i.signerPubkey));
  const others = registered ? [...registered].filter((pk) => !mine.has(pk)).length : 0;

  if (view === "create")
    return (
      <Modal onClose={onClose} className="max-w-2xl">
        <CreateInviteForm cid={cid} channels={allChannels} onBack={() => setView("list")} onCreated={() => setView("list")} />
      </Modal>
    );

  return (
    <Modal onClose={onClose} className="max-w-2xl">
      <div className="flex items-center gap-2 mb-4 flex-wrap">
        <h2 className="text-lg font-bold flex-1">Invite links</h2>
        <InviteHostSelect value={hostId} />
        {canCreate && (
          <button className="btn btn-primary gap-1.5" onClick={() => setView("create")}>
            <Plus size={18} />
            New invite
          </button>
        )}
      </div>
      {!canCreate && <p className="text-sm opacity-60 mb-3">You need the Create Invites permission to create links.</p>}
      {invites.length === 0 ? (
        <p className="py-8 text-center text-sm opacity-60">No active invite links.</p>
      ) : (
        <ul className="-mx-2 max-h-[60vh] overflow-y-auto">
          {invites.map((invite) => {
            const url = rehostInviteUrl(invite.url, hostBase);
            return (
              <li key={invite.token} className="flex items-center gap-2 px-2 py-2.5 rounded-lg hover:bg-base-200">
                <div className="min-w-0 flex-1 mr-2">
                  <div className="font-medium truncate">{invite.label || "Untitled link"}</div>
                  <div className="text-xs opacity-60 truncate">
                    <ExpiryText expiresAt={invite.expiresAt} now={now} />
                    {" · "}Created {new Date(invite.createdAt * 1000).toLocaleDateString()}
                  </div>
                  <ChannelGrantLine channels={invite.channels} names={channelNames} />
                  <div className="font-mono text-xs truncate opacity-40" title={url}>{url}</div>
                </div>
                <button className="btn btn-ghost gap-1.5 shrink-0" onClick={() => copy(url, invite.token)}>
                  {copied === invite.token ? <Check size={16} className="text-success" /> : <Copy size={16} />}
                  {copied === invite.token ? "Copied" : "Copy link"}
                </button>
              </li>
            );
          })}
        </ul>
      )}

      <div className="flex items-center mt-3 gap-2">
        <p className="text-xs opacity-50 flex-1">{others > 0 && `+${plural(others, "link")} by other members`}</p>
        {onManage && (canCreate || invites.length > 0) && (
          <button className="btn btn-ghost gap-1.5" onClick={onManage}>
            <Settings2 size={16} />
            Manage invites
          </button>
        )}
      </div>
    </Modal>
  );
}

/** The private channels a link grants, flagged because it hands over their history. */
export function ChannelGrantLine({ channels, names }: { channels?: string[]; names: Map<string, string> }) {
  if (!channels?.length) return null;
  return (
    <div className="text-xs text-warning flex items-center gap-1 truncate">
      <Lock size={11} className="shrink-0" />
      Includes {channels.map((id) => names.get(id) ?? "a private channel").join(", ")}
    </div>
  );
}

/** `now` is passed in rather than read here, keeping render pure. Both
 *  `expiresAt` and `now` are unix seconds (CORD-05). */
export function ExpiryText({ expiresAt, now }: { expiresAt?: number; now: number }) {
  if (!expiresAt) return <>Never expires</>;
  const left = expiresAt - now;
  if (left <= 0) return <span className="text-error">Expired {new Date(expiresAt * 1000).toLocaleDateString()}</span>;
  return <>Expires in {formatDuration(left)}</>;
}

/** A coarse human duration. Rounds, never ceils: a link minted seconds ago with a
 *  7-day lifetime has a hair over 7 days left, which ceil would advertise as 8. */
export function formatDuration(seconds: number): string {
  if (seconds < 3_600) return plural(Math.max(1, Math.round(seconds / 60)), "minute");
  const hours = Math.round(seconds / 3_600);
  return hours < 24 ? plural(hours, "hour") : plural(Math.round(hours / 24), "day");
}

export function plural(n: number, unit: string): string {
  return `${n} ${unit}${n === 1 ? "" : "s"}`;
}
