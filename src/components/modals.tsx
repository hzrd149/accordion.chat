import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { Subscription } from "rxjs";
import { Check, ClipboardPaste, Eye, KeyRound, Lock, X } from "lucide-react";
import { use$, useActiveAccount } from "applesauce-react/hooks";
import { useConcord } from "../hooks/use-concord";
import { useCommunity } from "../hooks/use-community";
import { useInvitePreview, type InvitePreview } from "../hooks/use-invite-preview";
import { UserAvatar, UserName } from "./User";
import { toast, toastSuccess } from "../services/toasts";
import { openPreview } from "../services/community-preview";
import { describeSignerRequest, nextSignerRequestId, signerApprovalHint, signerRequests$, type SignerRequest } from "../services/signer-activity";
import { COMMUNITY_LIST_KIND, ENCRYPTED_SEAL_KIND, PLAINTEXT_SEAL_KIND, getInviteBundleExpiry, rumorMs } from "@applesauce/concord/helpers";
import { CommunityRootUnverifiedError } from "@applesauce/concord";
import type { ChatMessage } from "../chat/fold";
import { TOPIC_MAX_BYTES, utf8Length } from "../views/channel-settings/shared";

export function Modal({ children, onClose, className = "" }: { children: ReactNode; onClose: () => void; className?: string }) {
  return (
    <div className="modal modal-open safe-modal" onClick={onClose}>
      <div className={`modal-box safe-modal-box ${className}`} onClick={(e) => e.stopPropagation()}>
        {children}
      </div>
      <div className="modal-backdrop" />
    </div>
  );
}

/** Reusable confirm dialog. `onConfirm` may be async; the button shows a busy
 *  state and any thrown error is surfaced inline until dismissed. */
export function ConfirmModal({
  title,
  body,
  confirmLabel = "Confirm",
  cancelLabel = "Cancel",
  danger = false,
  onConfirm,
  onClose,
}: {
  title: string;
  body: ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
  onConfirm: () => Promise<void> | void;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && !busy && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onClose]);

  return (
    <Modal onClose={busy ? () => {} : onClose}>
      <h2 className="text-lg font-bold">{title}</h2>
      <div className="py-3 text-sm leading-relaxed">{body}</div>
      {error && <div className="alert alert-error text-sm mb-3">{error}</div>}
      <div className="modal-action">
        <button className="btn btn-ghost" disabled={busy} onClick={onClose}>
          {cancelLabel}
        </button>
        <button
          className={`btn ${danger ? "btn-error" : "btn-primary"}`}
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            setError(null);
            try {
              await onConfirm();
              onClose();
            } catch (err) {
              setError(err instanceof Error ? err.message : String(err));
              setBusy(false);
            }
          }}
        >
          {busy ? "…" : confirmLabel}
        </button>
      </div>
    </Modal>
  );
}

/** Debug view: the decoded chat rumor and its derived ordering metadata. */
export function RawEventModal({ message, onClose }: { message: ChatMessage; onClose: () => void }) {
  const { raw } = message;
  const [copied, setCopied] = useState(false);

  // The decoded plane rumor plus the CORD-02 ms ordering basis. (The 1059 wrapper
  // details — wrap id, seal kind, seal event — aren't exposed by the store, which
  // holds decoded rumors, not raw giftwraps.)
  const debug = {
    rumor: raw,
    author: raw.pubkey,
    ms: rumorMs(raw),
  };
  const json = JSON.stringify(debug, null, 2);

  async function copy() {
    await navigator.clipboard.writeText(json);
    setCopied(true);
  }

  return (
    <Modal onClose={onClose}>
      <h2 className="text-lg font-bold">Raw event</h2>
      <p className="text-sm opacity-60 mb-3">The decoded rumor and its CORD-01 wrapper metadata, for debugging.</p>
      <pre className="max-h-[60vh] overflow-auto rounded-box bg-base-300 p-3 font-mono text-xs leading-relaxed whitespace-pre select-text">{json}</pre>
      <div className="modal-action">
        <button className="btn btn-ghost" onClick={onClose}>
          Close
        </button>
        <button className="btn btn-primary" onClick={copy}>
          {copied ? "Copied!" : "Copy JSON"}
        </button>
      </div>
    </Modal>
  );
}

export function CreateCommunityModal({ onClose, onCreated }: { onClose: () => void; onCreated: (id: string) => void }) {
  const client = useConcord();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [relays, setRelays] = useState("wss://relay.damus.io\nwss://nos.lol");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [createdId, setCreatedId] = useState<string>();

  async function create() {
    if (busy) return;
    setBusy(true);
    setError("");
    const existing = new Set(client.communities$.value.map((state) => state.material.community_id));
    try {
      const relayList = relays.split("\n").map((r) => r.trim()).filter(Boolean);
      // Concord founds the community privately and lists it only once every setup
      // event is confirmed; an interrupted creation resumes on the next start.
      const community = await client.createNewCommunity(name.trim(), description.trim(), relayList);
      onCreated(community.communityId);
    } catch (e) {
      // A failure after promotion (list delivery) still leaves a usable community.
      const created = client.communities$.value.find(({ material }) =>
        !existing.has(material.community_id) && material.owner === client.pubkey && material.name === name.trim());
      setCreatedId(created?.material.community_id);
      setError((e as Error).message);
      setBusy(false);
    }
  }

  return (
    <Modal onClose={() => { if (!busy) onClose(); }}>
      <h2 className="text-lg font-bold">Create a community</h2>
      <p className="text-sm opacity-60 mb-5">Your community, your rules. It's yours forever — you're the owner.</p>
      {error && <div className="alert alert-error text-sm mb-3">{error}</div>}
      {busy && (
        <div className="rounded-box bg-base-200 p-4 mb-4" aria-busy="true">
          <progress className="progress progress-primary w-full" aria-label="Creating community" />
          <p className="mt-3 text-xs opacity-60">Signing and relay synchronization can take a little while. Check your signer for approval requests.</p>
        </div>
      )}
      <fieldset disabled={busy || !!createdId}>
        <div className="mb-4">
          <label className="label text-xs font-semibold uppercase opacity-70">Community name</label>
          <input className="input input-bordered w-full" value={name} onChange={(e) => setName(e.target.value)} placeholder="My Community" maxLength={64} autoFocus />
        </div>
        <div className="mb-4">
          <label className="label text-xs font-semibold uppercase opacity-70">Description (optional)</label>
          <input className="input input-bordered w-full" value={description} onChange={(e) => setDescription(e.target.value)} placeholder="What's it about?" />
        </div>
        <div className="mb-4">
          <label className="label text-xs font-semibold uppercase opacity-70">Relays (one per line)</label>
          <textarea className="textarea textarea-bordered w-full" value={relays} onChange={(e) => setRelays(e.target.value)} rows={3} />
        </div>
      </fieldset>
      <div className="modal-action">
        <button className="btn btn-ghost" onClick={onClose} disabled={busy}>
          Cancel
        </button>
        {error && createdId ? (
          <button className="btn btn-primary" onClick={() => onCreated(createdId)}>Open community</button>
        ) : <button className="btn btn-primary" onClick={create} disabled={!name.trim() || busy}>
          {busy ? "Creating…" : "Create"}
        </button>}
      </div>
    </Modal>
  );
}

const JOIN_STEPS = [
  ["Verifying the invite and the community owner", "Invite and community owner verified"],
  ["Saving your membership keys on this device", "Membership keys saved on this device"],
  ["Announcing your membership to the community", "Membership announced"],
  ["Syncing your community list to your other devices", "Joined"],
] as const;

/** Turn the SDK's protocol-level join errors into something a user can act on. */
export function describeJoinError(error: unknown, rejected: SignerRequest | undefined): string {
  if (rejected) return `Your signer did not complete "${describeSignerRequest(rejected)}" (${rejected.error ?? "rejected"}). Joining needs that approval — try again and approve the request.`;
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof CommunityRootUnverifiedError)
    return error.reason === "unreachable"
      ? "Couldn't reach the community's relays to verify its owner. Check your connection and try again."
      : "The community's owner could not be verified from its relays, so the invite can't be trusted yet. Try again later.";
  if (/not found or revoked/.test(message)) return "This invite was not found or has been revoked.";
  if (/expired/.test(message)) return "This invite has expired.";
  return message;
}

export function JoinModal({
  initialLink = "",
  onClose,
  onJoined,
  onPreview,
}: {
  initialLink?: string;
  onClose: () => void;
  onJoined: (id: string) => void;
  onPreview: (id: string) => void;
}) {
  const client = useConcord();
  const account = useActiveAccount();
  const [link, setLink] = useState(initialLink);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [completed, setCompleted] = useState(0);
  const [pasteError, setPasteError] = useState("");
  // Clipboard reads need a secure context and browser support (absent in some WebViews).
  const canPaste = typeof navigator !== "undefined" && typeof navigator.clipboard?.readText === "function";
  // Signer requests with an id at or after this one were made during this join attempt.
  const [firstRequest, setFirstRequest] = useState<number | null>(null);
  const allRequests = use$(signerRequests$);
  const requests = firstRequest === null ? [] : (allRequests ?? []).filter((request) => request.id >= firstRequest);
  const progressSubscription = useRef<Subscription | null>(null);
  const closed = useRef(false);
  useEffect(() => () => {
    closed.current = true;
    progressSubscription.current?.unsubscribe();
  }, []);
  // Proactively fetch the invite bundle as the link is entered, so we can preview
  // the community before the user commits to joining.
  const preview = useInvitePreview(link);
  const ready = preview.status === "ready" && !preview.expired;
  const communities = use$(client.communities$);
  const alreadyMember = preview.status === "ready" &&
    !!communities?.some(({ material }) => material.community_id === preview.bundle.community_id);
  const started = busy || !!error || completed > 0;

  async function join() {
    if (busy || preview.status !== "ready") return;
    const cid = preview.bundle.community_id;
    const name = preview.bundle.name;
    setBusy(true);
    setError("");
    setCompleted(0);
    const startId = nextSignerRequestId();
    setFirstRequest(startId);
    const subscriptions = new Subscription();
    progressSubscription.current?.unsubscribe();
    progressSubscription.current = subscriptions;
    const advance = (step: number) => setCompleted((previous) => Math.max(previous, step));
    // The SDK has no join-progress callback. Observe its real milestones — the
    // engine being recorded, our signer being asked for the membership seal and
    // the community list, our Join folding into the roster — never a timer.
    const held = client.getCommunity(cid);
    if (held) advance(2); // already recorded: only the Join and list save remain
    else
      subscriptions.add(client.communities$.subscribe((states) => {
        if (!states.some(({ material }) => material.community_id === cid)) return;
        advance(1);
        const community = client.getCommunity(cid);
        if (community)
          subscriptions.add(community.members$.subscribe((members) => {
            if (members.has(client.pubkey)) advance(3);
          }));
      }));
    subscriptions.add(signerRequests$.subscribe((all) => {
      for (const request of all) {
        if (request.id < startId) continue;
        if (request.method === "sign" && (request.kind === ENCRYPTED_SEAL_KIND || request.kind === PLAINTEXT_SEAL_KIND))
          advance(2);
        if ((request.method === "sign" && request.kind === COMMUNITY_LIST_KIND) || (request.method === "encrypt" && request.self))
          advance(3);
      }
    }));
    try {
      const community = await client.joinByLink(link.trim());
      advance(JOIN_STEPS.length);
      // Hidden mid-join: report the outcome without yanking the user to another page.
      if (closed.current) toastSuccess(`Joined ${name}`);
      else onJoined(community.communityId);
    } catch (e) {
      const rejected = signerRequests$.value.find((request) => request.id >= startId && request.status === "failed");
      const message = describeJoinError(e, rejected);
      if (closed.current) toast(`Could not join ${name}: ${message}`, "error", 10_000);
      setError(message);
      setBusy(false);
    } finally {
      subscriptions.unsubscribe();
    }
  }

  const pending = requests.filter((request) => request.status === "pending");

  function changeLink(value: string) {
    setLink(value);
    setError("");
    setPasteError("");
    setCompleted(0);
    setFirstRequest(null);
  }
  async function paste() {
    try {
      const text = (await navigator.clipboard.readText()).trim();
      if (text) changeLink(text);
      else setPasteError("Clipboard is empty");
    } catch {
      setPasteError("Clipboard access was blocked");
    }
  }

  return (
    <Modal className="max-w-2xl" onClose={() => { if (!busy) onClose(); }}>
      <h2 className="text-lg font-bold">Join a community</h2>
      <p className="text-sm opacity-60 mb-5">Paste an invite link. Only people with the link can join.</p>
      <fieldset disabled={busy}>
        <div className="mb-4">
          <label className="label text-xs font-semibold uppercase opacity-70">Invite link</label>
          <div className="join w-full">
            <input
              className="input input-bordered join-item w-full"
              value={link}
              onChange={(e) => changeLink(e.target.value)}
              placeholder="https://…/invite/naddr…#…"
              autoFocus
            />
            {canPaste && (
              <button type="button" className="btn join-item" title="Paste from clipboard" onClick={paste}>
                <ClipboardPaste size={18} aria-hidden="true" />
                Paste
              </button>
            )}
          </div>
          {pasteError && <p role="alert" className="text-error text-xs mt-1">{pasteError}</p>}
        </div>
      </fieldset>
      <InvitePreviewCard preview={preview} />
      {alreadyMember && !started && (
        <p className="text-xs opacity-70 -mt-2 mb-4">You're already a member. Joining again re-sends your membership and adds any channels this invite grants.</p>
      )}
      {started && (
        <div className="rounded-box bg-base-200 p-4 mb-4" aria-busy={busy}>
          <progress
            className={`progress w-full ${error ? "progress-error" : "progress-primary"}`}
            value={completed}
            max={JOIN_STEPS.length}
            aria-label="Join progress"
          />
          <ol className="mt-3 space-y-2 text-sm" aria-live="polite" aria-relevant="additions text">
            {JOIN_STEPS.slice(0, Math.min(completed + 1, JOIN_STEPS.length)).map(([step, done], index) => (
              <li key={step} className="flex items-center gap-2">
                {index < completed
                  ? <Check className="size-4 shrink-0 text-success" aria-hidden="true" />
                  : busy
                    ? <span className="loading loading-spinner loading-xs shrink-0" aria-hidden="true" />
                    : <X className="size-4 shrink-0 text-error" aria-hidden="true" />}
                <span>{index < completed ? done : error ? `${step} — interrupted` : `${step}…`}</span>
              </li>
            ))}
          </ol>
          {requests.length > 0 && (
            <div className="mt-4 pt-3 border-t border-base-300">
              <div className="text-xs font-semibold uppercase opacity-70 mb-2">Signer requests</div>
              <ul className="space-y-1.5 text-sm" aria-live="polite">
                {requests.map((request) => (
                  <li key={request.id} className={`flex items-center gap-2 ${request.status === "pending" ? "font-medium" : "opacity-70"}`}>
                    {request.status === "done"
                      ? <Check className="size-4 shrink-0 text-success" aria-hidden="true" />
                      : request.status === "failed"
                        ? <X className="size-4 shrink-0 text-error" aria-hidden="true" />
                        : <KeyRound className="size-4 shrink-0 text-warning animate-pulse" aria-hidden="true" />}
                    <span>
                      {describeSignerRequest(request)}
                      {request.status === "pending" && " — waiting for approval"}
                      {request.status === "failed" && " — declined"}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {pending.length > 0 && (
            <div role="status" className="alert alert-warning text-sm mt-3 py-2">
              <KeyRound className="size-4 shrink-0" aria-hidden="true" />
              <span>Your signer is waiting for you. {signerApprovalHint(account?.type)}</span>
            </div>
          )}
          {busy && pending.length === 0 && (
            <p className="mt-3 text-xs opacity-60">
              Verifying and syncing with the community's relays can take a little while. If your signer asks for approval, it will show up here.
            </p>
          )}
        </div>
      )}
      {error && <div role="alert" className="alert alert-error text-sm mb-3">{error}</div>}
      <div className="modal-action">
        <button className="btn btn-ghost" onClick={onClose} title={busy ? "Joining continues in the background" : undefined}>
          {busy ? "Hide" : "Cancel"}
        </button>
        {preview.status === "ready" && !alreadyMember && !started && (
          <button className="btn" onClick={() => onPreview(openPreview(client, preview.bundle, link.trim()))}>
            <Eye size={18} aria-hidden="true" />
            Preview
          </button>
        )}
        <button className="btn btn-primary" onClick={join} disabled={!ready || busy}>
          {busy
            ? "Joining…"
            : error
              ? "Try again"
              : "Join"}
        </button>
      </div>
    </Modal>
  );
}

/** A preview of the community an invite link points at (name / icon / inviter),
 *  fetched before the user joins. */
function InvitePreviewCard({ preview }: { preview: InvitePreview }) {
  // Before joining there is no authorized community media handle. Do not decrypt
  // invite-supplied pointers through an unscoped fallback; show initials instead.
  if (preview.status === "idle") return null;

  if (preview.status === "loading")
    return (
      <div className="flex items-center gap-2 text-sm opacity-70 mb-4">
        <span className="loading loading-spinner loading-sm" />
        Looking up invite…
      </div>
    );

  if (preview.status === "error")
    return <div className="alert alert-warning text-sm mb-4">{preview.error}</div>;

  // status === "ready"
  const { bundle } = preview;
  const name = bundle.name;
  // Attribution is set to the inviter's hex pubkey by createInvite; only render a
  // profile when it looks like one.
  const inviter = /^[0-9a-f]{64}$/.test(bundle.creator_npub ?? "") ? bundle.creator_npub : undefined;
  const expiry = getInviteBundleExpiry(bundle);
  // A public channel's grant only repeats the community root (CORD-05 §1); list the private ones.
  const privateChannels = (bundle.channels ?? []).filter((channel) => channel.name && channel.key !== bundle.community_root);
  const relayHosts = bundle.relays.map(relayHost);
  return (
    <div className="mb-4 rounded-box bg-base-200 border border-base-300 overflow-hidden">
      <div className="flex items-center gap-4 p-4 bg-gradient-to-br from-primary/15 to-base-200">
        <div className="w-16 h-16 shrink-0 rounded-2xl bg-base-300 flex items-center justify-center font-bold text-2xl">
          {name.slice(0, 2).toUpperCase()}
        </div>
        <div className="min-w-0 flex-1">
          <div className="text-xl font-bold truncate">{name}</div>
          {inviter && (
            <div className="text-sm opacity-70 truncate flex items-center gap-1.5 mt-1">
              <UserAvatar pubkey={inviter} className="w-5 h-5" />
              Invited by <UserName pubkey={inviter} />
            </div>
          )}
        </div>
      </div>
      {bundle.description && (
        <p className="px-4 pt-3 text-sm whitespace-pre-line break-words line-clamp-6">{bundle.description}</p>
      )}
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 p-4 text-sm">
        {bundle.label && (
          <>
            <dt className="opacity-60">Link</dt>
            <dd className="min-w-0 truncate">{bundle.label}</dd>
          </>
        )}
        <dt className="opacity-60">Expires</dt>
        <dd className={preview.expired ? "text-error" : ""}>
          {expiry === undefined
            ? "Never"
            : preview.expired
              ? `Expired ${formatExpiry(expiry)}`
              : formatExpiry(expiry)}
        </dd>
        {privateChannels.length > 0 && (
          <>
            <dt className="opacity-60">Private channels</dt>
            <dd className="min-w-0 flex flex-wrap gap-1">
              {privateChannels.map((channel) => (
                <span key={channel.id} className="badge badge-ghost gap-1 max-w-full">
                  <Lock className="size-3 shrink-0" aria-hidden="true" />
                  <span className="truncate">{channel.name}</span>
                </span>
              ))}
            </dd>
          </>
        )}
        {relayHosts.length > 0 && (
          <>
            <dt className="opacity-60">Relays</dt>
            <dd className="min-w-0 truncate" title={bundle.relays.join("\n")}>{relayHosts.join(", ")}</dd>
          </>
        )}
      </dl>
    </div>
  );
}

function relayHost(url: string): string {
  try { return new URL(url).host; }
  catch { return url; }
}

function formatExpiry(seconds: number): string {
  return new Date(seconds * 1000).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

export function CreateChannelModal({ cid, category: initialCategory, onClose }: { cid: string; category?: string; onClose: () => void }) {
  const account = useActiveAccount();
  const pubkey = account?.pubkey ?? "";
  const community = useCommunity(cid);
  // The granular slices, not the aggregate `state$` — that re-emits on any fold
  // change, including a chat message in any channel.
  const roles = use$(community?.roles$);
  const grants = use$(community?.grants$);
  const liveCategories = use$(community?.categories$) ?? [];
  const rolesV2 = use$(community?.rolesV2$) ?? false;
  const [name, setName] = useState("");
  const [priv, setPriv] = useState(false);
  const [view, setView] = useState<"chat" | "forum">("chat");
  const [category, setCategory] = useState(initialCategory ?? "");
  const [topic, setTopic] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const topicText = topic.trim();
  const topicTooLong = utf8Length(topicText) > TOPIC_MAX_BYTES;

  async function create() {
    if (!community || topicTooLong) return;
    setBusy(true);
    setError("");
    try {
      const slug = name.trim().toLowerCase().replace(/\s+/g, "-");
      const channelId = await community.admin.createChannel(slug, {
        private: priv, view, category: category || undefined, topic: topicText || undefined,
      });
      // A legacy private channel's membership is a channel-scoped role (CORD-04 §2,
      // see chat/channel-roles.ts): mint it and self-grant so the creator is roster
      // member #1. Roles v2 has no scoped roles; public channels need none.
      if (priv && !rolesV2 && channelId && roles && grants) {
        const roleId = await community.admin.createRole(`#${slug}`, roles.length + 1, 0n, {
          kind: "channel",
          channel_id: channelId,
        });
        const mine = new Set(grants.get(pubkey) ?? []);
        mine.add(roleId);
        await community.admin.grantRoles(pubkey, [...mine]);
      }
      onClose();
    } catch (e) {
      // createChannel now asserts a 64-byte cap on the name before minting the
      // channel key, so an over-long name is a real, reportable refusal rather
      // than a silent no-op.
      setError((e as Error).message);
      setBusy(false);
    }
  }

  return (
    <Modal onClose={onClose}>
      <h2 className="text-lg font-bold mb-4">Create channel</h2>
      <label className="label text-xs font-semibold uppercase opacity-70">Channel layout</label>
      <select className="select select-bordered w-full mb-4" value={view}
        onChange={(event) => setView(event.target.value as "chat" | "forum")}>
        <option value="chat">Chat</option>
        <option value="forum">Forum (titled posts with replies)</option>
      </select>
      <div className="mb-4">
        <label className="label text-xs font-semibold uppercase opacity-70">Channel name</label>
        <input className="input input-bordered w-full" value={name} onChange={(e) => setName(e.target.value)} placeholder="new-channel" autoFocus maxLength={64} />
      </div>
      <div className="mb-4">
        <label className="label text-xs font-semibold uppercase opacity-70" htmlFor="create-channel-topic">Topic (optional)</label>
        <textarea id="create-channel-topic" rows={2} value={topic} onChange={(e) => setTopic(e.target.value)}
          className={`textarea textarea-bordered w-full ${topicTooLong ? "textarea-error" : ""}`}
          placeholder={view === "forum" ? "What this forum is for" : "What this channel is about"} />
        {topicTooLong && <p className="text-xs text-error mt-1">Topic is too long (at most {TOPIC_MAX_BYTES} bytes).</p>}
      </div>
      {rolesV2 && liveCategories.length > 0 && (
        <div className="mb-4">
          <label className="label text-xs font-semibold uppercase opacity-70">Category</label>
          <select className="select select-bordered w-full" value={category} onChange={(e) => setCategory(e.target.value)}>
            <option value="">No category</option>
            {liveCategories.map((c) => <option key={c.id} value={c.id}>{c.name || "Unnamed category"}</option>)}
          </select>
        </div>
      )}
      <label className="flex items-center gap-2.5 p-2 rounded-lg cursor-pointer hover:bg-base-200">
        <input type="checkbox" className="checkbox checkbox-sm" checked={priv} onChange={(e) => setPriv(e.target.checked)} />
        <span className="text-sm">Private channel (only people you add can read it)</span>
      </label>
      <p className="text-xs opacity-60 px-2 pt-1">Every channel supports end-to-end-encrypted calls — start one from the channel header.</p>
      {error && <div className="alert alert-error text-sm mt-3">{error}</div>}
      <div className="modal-action">
        <button className="btn btn-ghost" onClick={onClose}>
          Cancel
        </button>
        <button className="btn btn-primary" onClick={create} disabled={!name.trim() || topicTooLong || busy}>
          Create
        </button>
      </div>
    </Modal>
  );
}
