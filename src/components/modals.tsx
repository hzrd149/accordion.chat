import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { Subscription } from "rxjs";
import { Check, KeyRound, X } from "lucide-react";
import { use$, useActiveAccount } from "applesauce-react/hooks";
import { useConcord } from "../hooks/use-concord";
import { useCommunity } from "../hooks/use-community";
import { useInvitePreview, type InvitePreview } from "../hooks/use-invite-preview";
import { UserAvatar, UserName } from "./User";
import { toast, toastSuccess } from "../services/toasts";
import { describeSignerRequest, nextSignerRequestId, signerApprovalHint, signerRequests$, type SignerRequest } from "../services/signer-activity";
import { COMMUNITY_LIST_KIND, ENCRYPTED_SEAL_KIND, PLAINTEXT_SEAL_KIND, rumorMs } from "@applesauce/concord/helpers";
import { CommunityRootUnverifiedError } from "@applesauce/concord";
import type { ChatMessage } from "../chat/fold";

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

const CREATION_STEPS = [
  ["Generating community keys", "Community keys generated"],
  ["Signing community metadata", "Community metadata signed"],
  ["Setting up pins and #general", "Default channel initialized"],
  ["Signing your membership", "Owner membership initialized"],
  ["Saving and syncing your community keys", "Creation finished"],
] as const;

export function CreateCommunityModal({ onClose, onCreated }: { onClose: () => void; onCreated: (id: string) => void }) {
  const client = useConcord();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [relays, setRelays] = useState("wss://relay.damus.io\nwss://nos.lol");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [completed, setCompleted] = useState(0);
  const [createdId, setCreatedId] = useState<string>();
  const progressSubscription = useRef<Subscription | null>(null);
  useEffect(() => () => progressSubscription.current?.unsubscribe(), []);

  async function create() {
    if (busy) return;
    setBusy(true);
    setError("");
    setCompleted(0);
    const subscriptions = new Subscription();
    progressSubscription.current = subscriptions;
    try {
      const relayList = relays.split("\n").map((r) => r.trim()).filter(Boolean);
      const existing = new Set(client.communities$.value.map((state) => state.material.community_id));
      let observed = false;
      const advance = (step: number) => setCompleted((previous) => Math.max(previous, step));
      // The SDK has no creation-progress callback. Discover the new local engine,
      // then observe its actual milestones; never infer progress from a timer.
      subscriptions.add(client.communities$.subscribe((states) => {
        if (observed) return;
        const state = states.find(({ material }) =>
          !existing.has(material.community_id) && material.owner === client.pubkey && material.name === name.trim(),
        );
        if (!state) return;
        const community = client.getCommunity(state.material.community_id);
        if (!community) return;
        observed = true;
        setCreatedId(community.communityId);
        advance(1);
        subscriptions.add(community.metadata$.subscribe((metadata) => {
          if (metadata) advance(2);
        }));
        subscriptions.add(community.channelViews$.subscribe((channels) => {
          if (channels.length) advance(3);
        }));
        subscriptions.add(community.members$.subscribe((members) => {
          if (members.has(client.pubkey)) advance(4);
        }));
      }));
      const community = await client.createNewCommunity(name.trim(), description.trim(), relayList);
      advance(CREATION_STEPS.length);
      onCreated(community.communityId);
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    } finally {
      subscriptions.unsubscribe();
    }
  }

  return (
    <Modal onClose={() => { if (!busy) onClose(); }}>
      <h2 className="text-lg font-bold">Create a community</h2>
      <p className="text-sm opacity-60 mb-5">Your community, your rules. It's yours forever — you're the owner.</p>
      {error && <div className="alert alert-error text-sm mb-3">{error}</div>}
      {(busy || error || completed > 0) && (
        <div className="rounded-box bg-base-200 p-4 mb-4" aria-busy={busy}>
          <progress
            className={`progress w-full ${error ? "progress-error" : "progress-primary"}`}
            value={completed}
            max={CREATION_STEPS.length}
            aria-label="Community creation progress"
          />
          <ol className="mt-3 space-y-2 text-sm" aria-live="polite" aria-relevant="additions text">
            {CREATION_STEPS.slice(0, Math.min(completed + 1, CREATION_STEPS.length)).map(([pending, done], index) => (
              <li key={pending} className="flex items-center gap-2">
                {index < completed
                  ? <Check className="size-4 shrink-0 text-success" aria-hidden="true" />
                  : busy
                    ? <span className="loading loading-spinner loading-xs shrink-0" aria-hidden="true" />
                    : <span className="size-4 shrink-0 text-error" aria-hidden="true">!</span>}
                <span>{index < completed ? done : error ? `${pending} — interrupted` : `${pending}…`}</span>
              </li>
            ))}
          </ol>
          {busy && <p className="mt-3 text-xs opacity-60">Signing and relay synchronization can take a little while. Check your signer for approval requests.</p>}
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
function describeJoinError(error: unknown, rejected: SignerRequest | undefined): string {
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
}: {
  initialLink?: string;
  onClose: () => void;
  onJoined: (id: string) => void;
}) {
  const client = useConcord();
  const account = useActiveAccount();
  const [link, setLink] = useState(initialLink);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [completed, setCompleted] = useState(0);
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

  return (
    <Modal onClose={() => { if (!busy) onClose(); }}>
      <h2 className="text-lg font-bold">Join a community</h2>
      <p className="text-sm opacity-60 mb-5">Paste an invite link. Only people with the link can join.</p>
      <fieldset disabled={busy}>
        <div className="mb-4">
          <label className="label text-xs font-semibold uppercase opacity-70">Invite link</label>
          <input
            className="input input-bordered w-full"
            value={link}
            onChange={(e) => {
              setLink(e.target.value);
              setError("");
              setCompleted(0);
              setFirstRequest(null);
            }}
            placeholder="https://…/invite/naddr…#…"
            autoFocus
          />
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
        <button className="btn btn-primary" onClick={join} disabled={!ready || busy}>
          {busy
            ? "Joining…"
            : error
              ? "Try again"
              : preview.status === "ready"
                ? `Join ${preview.bundle.name}`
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
  const name = preview.bundle.name;
  // Attribution is set to the inviter's hex pubkey by createInvite; only render a
  // profile when it looks like one.
  const inviter = /^[0-9a-f]{64}$/.test(preview.bundle.creator_npub ?? "") ? preview.bundle.creator_npub : undefined;
  return (
    <div className="flex items-center gap-3 p-3 mb-4 rounded-box bg-base-200 border border-base-300">
      <div className="w-12 h-12 shrink-0 rounded-2xl bg-base-300 overflow-hidden flex items-center justify-center font-semibold text-lg">
        {name.slice(0, 2).toUpperCase()}
      </div>
      <div className="min-w-0 flex-1">
        <div className="font-semibold truncate">{name}</div>
        {inviter && (
          <div className="text-[11px] opacity-60 truncate flex items-center gap-1">
            <UserAvatar pubkey={inviter} className="w-4 h-4" />
            invited by <UserName pubkey={inviter} />
          </div>
        )}
        {preview.expired && <div className="text-error text-[11px] mt-0.5">This invite has expired.</div>}
      </div>
    </div>
  );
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
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function create() {
    if (!community) return;
    setBusy(true);
    setError("");
    try {
      const slug = name.trim().toLowerCase().replace(/\s+/g, "-");
      const channelId = await community.admin.createChannel(slug, { private: priv, view, category: category || undefined });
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
        <button className="btn btn-primary" onClick={create} disabled={!name.trim() || busy}>
          Create
        </button>
      </div>
    </Modal>
  );
}
