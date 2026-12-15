import { useEffect, useState } from "react";
import { Check, CopyPlus, Copy, Link2, Plus, RefreshCw, Search, Trash2 } from "lucide-react";
import { use$, useActiveAccount } from "applesauce-react/hooks";
import { PERM } from "@applesauce/concord";
import type { ChannelView, ConcordCommunity, ConcordInviteLink } from "@applesauce/concord";
import { useConcord } from "../hooks/use-concord";
import { useCommunity } from "../hooks/use-community";
import { inviteHost$, inviteHostBase, rehostInviteUrl } from "../services/invite-host";
import { toastError, toastSuccess } from "../services/toasts";
import { ConfirmModal, Modal } from "../components/modals";
import { QRCode } from "../components/QRCode";
import {
  ChannelGrantLine,
  CreateInviteForm,
  ExpiryText,
  InviteHostSelect,
  plural,
  useCopy,
} from "../components/invite-links";
import type { InviteDraft } from "../components/invite-links";
import { DiscoverListingToggle } from "./community-discover-listing";
import { unlistRevokedLinks } from "../services/discover-listings";

const NO_INVITES: ConcordInviteLink[] = [];
const NO_CHANNELS: ChannelView[] = [];
/** A live link with less than this left is flagged as expiring soon. */
const EXPIRING_SOON = 86_400;

type LinkState = "active" | "expired" | "revoked";
type Filter = LinkState | "all";
type Sort = "newest" | "oldest" | "expiry" | "label";

const FILTERS: { id: Filter; label: string }[] = [
  { id: "active", label: "Active" },
  { id: "expired", label: "Expired" },
  { id: "revoked", label: "Revoked" },
  { id: "all", label: "All" },
];

function linkState(invite: ConcordInviteLink, now: number): LinkState {
  if (invite.revoked) return "revoked";
  if (invite.expiresAt && invite.expiresAt <= now) return "expired";
  return "active";
}

function useNowSeconds(): number {
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    const id = setInterval(() => setNow(Math.floor(Date.now() / 1000)), 30_000);
    return () => clearInterval(id);
  }, []);
  return now;
}

/** Whether this user may see the Invites settings page: they can mint links, or
 *  still hold links of their own here (revocable after losing the permission). */
export function useCanManageInvites(cid: string): boolean {
  const client = useConcord();
  const community = useCommunity(cid);
  const canCreate = use$(() => community?.can$(PERM.CREATE_INVITE), [community]) ?? false;
  const entries = use$(client.invites.entries$) ?? NO_INVITES;
  return canCreate || entries.some((i) => i.communityId === cid && !i.revoked);
}

/**
 * Community settings → Invites. Manages the links this user minted for the
 * community, which live in their private CORD-05 Invite List (kind 13303) and so
 * include links made on other devices. Other members' links are visible only as
 * Registry coordinates (CORD-05 §5) — no URL, label or token — so they are
 * counted, not listed, and only their creators can revoke them.
 */
export function InvitesPage({ cid }: { cid: string }) {
  const client = useConcord();
  const account = useActiveAccount();
  const community = useCommunity(cid);
  const entries = use$(client.invites.entries$) ?? NO_INVITES;
  const canCreate = use$(() => community?.can$(PERM.CREATE_INVITE), [community]) ?? false;
  const registered = use$(() => community?.inviteLinks$, [community]);
  const refreshStatus = use$(() => community?.inviteRefreshStatus$, [community]);
  const channels = use$(() => community?.channelViews$, [community]) ?? NO_CHANNELS;
  const hostId = use$(inviteHost$);
  const hostBase = inviteHostBase(hostId);
  const now = useNowSeconds();
  const [copied, copy] = useCopy();

  const [filter, setFilter] = useState<Filter>("active");
  const [sort, setSort] = useState<Sort>("newest");
  const [query, setQuery] = useState("");
  const [creating, setCreating] = useState<InviteDraft | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [revoking, setRevoking] = useState<ConcordInviteLink[] | null>(null);

  const channelNames = new Map(channels.map((c) => [c.channel_id, c.name]));
  const refreshFailures = new Map((refreshStatus?.failures ?? []).map((f) => [f.signerPubkey, f.error]));

  const mine = entries.filter((i) => i.communityId === cid);
  const counts: Record<Filter, number> = { active: 0, expired: 0, revoked: 0, all: mine.length };
  for (const i of mine) counts[linkState(i, now)]++;
  const myPubkeys = new Set(mine.filter((i) => !i.revoked).map((i) => i.signerPubkey));
  const others = registered ? [...registered].filter((pk) => !myPubkeys.has(pk)).length : 0;
  const expired = mine.filter((i) => linkState(i, now) === "expired");
  const opened = open ? mine.find((i) => i.token === open) : undefined;

  const q = query.trim().toLowerCase();
  const rows = mine
    .filter((i) => filter === "all" || linkState(i, now) === filter)
    .filter(
      (i) =>
        !q ||
        (i.label ?? "untitled link").toLowerCase().includes(q) ||
        i.channels?.some((id) => channelNames.get(id)?.toLowerCase().includes(q)),
    )
    .sort((a, b) => {
      switch (sort) {
        case "oldest":
          return a.createdAt - b.createdAt;
        case "expiry":
          return (a.expiresAt ?? Infinity) - (b.expiresAt ?? Infinity);
        case "label":
          return (a.label ?? "").localeCompare(b.label ?? "");
        default:
          return b.createdAt - a.createdAt;
      }
    });

  /** Problems with a link that need the creator's attention, shown as badges. */
  function issuesOf(invite: ConcordInviteLink) {
    const state = linkState(invite, now);
    return {
      state,
      refreshError: state === "active" ? refreshFailures.get(invite.signerPubkey) : undefined,
      // A live link missing from our Registry doesn't count toward the
      // community being Public, and members can't see it exists.
      unregistered: state === "active" && registered !== undefined && !registered.has(invite.signerPubkey),
      expiringSoon: state === "active" && !!invite.expiresAt && invite.expiresAt - now < EXPIRING_SOON,
    };
  }

  async function revokeAll(links: ConcordInviteLink[]) {
    // Sequential: each revoke rewrites the same Invite List and Registry entity.
    const failed: string[] = [];
    const revoked: ConcordInviteLink[] = [];
    for (const link of links) {
      try {
        await client.invites.revoke(link.token);
        revoked.push(link);
      } catch (e) {
        failed.push(`${link.label || "Untitled link"}: ${(e as Error).message}`);
      }
    }
    // A revoked Discover link's listings would only show a dead card.
    if (account) {
      await unlistRevokedLinks(account.signer, account.pubkey, revoked).then(
        (result) => { if (result?.rejected.length) toastError(`Still listed in Discover on ${plural(result.rejected.length, "relay")}`); },
        (e) => toastError(e),
      );
    }
    if (failed.length) throw new Error(`Couldn't revoke ${plural(failed.length, "link")}. ${failed.join("; ")}`);
    toastSuccess(links.length === 1 ? "Invite link revoked" : `${plural(links.length, "invite link")} revoked`);
  }

  function duplicate(invite: ConcordInviteLink) {
    setOpen(null);
    setCreating({
      label: invite.label,
      channels: invite.channels,
      lifetime: invite.expiresAt ? invite.expiresAt - invite.createdAt : undefined,
    });
  }

  if (!community) return null;

  return (
    <div>
      <div className="flex items-start gap-3 mb-1 flex-wrap">
        <div className="flex-1 min-w-0">
          <h1 className="text-xl font-bold">Invite links</h1>
          <p className="text-sm opacity-70 mt-1">
            Anyone with a live link can join. Links are stored in your private invite list, so ones you made on other
            devices appear here too.
          </p>
        </div>
        {canCreate && (
          <button className="btn btn-primary gap-1.5" onClick={() => setCreating({})}>
            <Plus size={18} />
            New invite
          </button>
        )}
      </div>

      <DiscoverListingToggle cid={cid} community={community} now={now} />

      <InviteListStatus />

      <CommunityAccessSummary registered={registered} others={others} />

      {!canCreate && (
        <div className="alert text-sm my-3">
          You need the Create Invites permission to make new links. You can still revoke links you created.
        </div>
      )}

      <div className="flex items-center gap-2 flex-wrap mt-5 mb-3">
        <div role="tablist" className="tabs tabs-box">
          {FILTERS.map((f) => (
            <button
              key={f.id}
              role="tab"
              className={`tab gap-1.5 ${filter === f.id ? "tab-active" : ""}`}
              onClick={() => setFilter(f.id)}
            >
              {f.label}
              <span className="opacity-60">{counts[f.id]}</span>
            </button>
          ))}
        </div>
        <div className="flex-1" />
        {expired.length > 0 && (
          <button className="btn btn-ghost gap-1.5" onClick={() => setRevoking(expired)}>
            <Trash2 size={16} />
            Clean up {plural(expired.length, "expired link")}
          </button>
        )}
      </div>

      <div className="flex items-center gap-2 flex-wrap mb-3">
        <label className="input input-bordered flex items-center gap-2 flex-1 min-w-48">
          <Search size={16} className="opacity-50" />
          <input
            type="search"
            className="grow"
            placeholder="Search labels and channels"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>
        <select className="select w-auto" aria-label="Sort" value={sort} onChange={(e) => setSort(e.target.value as Sort)}>
          <option value="newest">Newest first</option>
          <option value="oldest">Oldest first</option>
          <option value="expiry">Expiring soonest</option>
          <option value="label">Label</option>
        </select>
        <InviteHostSelect value={hostId} />
      </div>

      {rows.length === 0 ? (
        <EmptyState filter={filter} searching={!!q} total={mine.length} canCreate={canCreate} onCreate={() => setCreating({})} />
      ) : (
        <ul className="flex flex-col gap-1">
          {rows.map((invite) => {
            const issues = issuesOf(invite);
            return (
              <li key={invite.token} className={`flex items-center gap-2 rounded-lg hover:bg-base-200 ${issues.state === "revoked" ? "opacity-60" : ""}`}>
                <button className="min-w-0 flex-1 text-left px-3 py-2.5 cursor-pointer" onClick={() => setOpen(invite.token)}>
                  <InviteSummary invite={invite} issues={issues} now={now} channelNames={channelNames} />
                </button>
                {issues.state === "active" && (
                  <button className="btn btn-ghost mr-2 gap-1.5 shrink-0" onClick={() => copy(rehostInviteUrl(invite.url, hostBase), invite.token)}>
                    {copied === invite.token ? <Check size={16} className="text-success" /> : <Copy size={16} />}
                    {copied === invite.token ? "Copied" : "Copy link"}
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {opened && (
        <InviteDetailModal
          community={community}
          invite={opened}
          issues={issuesOf(opened)}
          url={rehostInviteUrl(opened.url, hostBase)}
          now={now}
          canCreate={canCreate}
          channelNames={channelNames}
          onDuplicate={() => duplicate(opened)}
          onRevoke={() => setRevoking([opened])}
          onClose={() => setOpen(null)}
        />
      )}
      {creating && (
        <Modal onClose={() => setCreating(null)} className="max-w-2xl">
          <CreateInviteForm
            cid={cid}
            channels={channels}
            initial={creating}
            onBack={() => setCreating(null)}
            onCreated={(invite) => {
              setCreating(null);
              setFilter("active");
              // The clipboard may refuse once the signer round-trip has used up
              // the click's user activation; the link is in the list either way.
              copy(rehostInviteUrl(invite.url, hostBase), invite.token).then(
                () => toastSuccess("Invite link created and copied"),
                () => toastSuccess("Invite link created"),
              );
            }}
          />
        </Modal>
      )}
      {revoking && (
        <ConfirmModal
          title={revoking.length === 1 ? "Revoke invite link?" : `Revoke ${plural(revoking.length, "invite link")}?`}
          danger
          confirmLabel="Revoke"
          body={<RevokeWarning links={revoking} registered={registered} channelNames={channelNames} />}
          onConfirm={async () => {
            await revokeAll(revoking);
            setOpen(null);
          }}
          onClose={() => setRevoking(null)}
        />
      )}
    </div>
  );
}

type LinkIssues = {
  state: LinkState;
  refreshError?: unknown;
  unregistered: boolean;
  expiringSoon: boolean;
};

function IssueBadges({ issues }: { issues: LinkIssues }) {
  return (
    <>
      {issues.state === "expired" && <span className="badge badge-error badge-sm">Expired</span>}
      {issues.state === "revoked" && <span className="badge badge-ghost badge-sm">Revoked</span>}
      {issues.expiringSoon && <span className="badge badge-warning badge-sm">Expires soon</span>}
      {issues.unregistered && <span className="badge badge-warning badge-sm">Not registered</span>}
      {issues.refreshError !== undefined && <span className="badge badge-error badge-sm">Refresh failed</span>}
    </>
  );
}

function InviteSummary({
  invite,
  issues,
  now,
  channelNames,
}: {
  invite: ConcordInviteLink;
  issues: LinkIssues;
  now: number;
  channelNames: Map<string, string>;
}) {
  return (
    <>
      <div className="flex items-center gap-2 flex-wrap">
        <span className="font-medium truncate">{invite.label || "Untitled link"}</span>
        <IssueBadges issues={issues} />
      </div>
      <div className="text-xs opacity-60 truncate">
        {issues.state !== "revoked" && (
          <>
            <ExpiryText expiresAt={invite.expiresAt} now={now} />
            {" · "}
          </>
        )}
        Created {new Date(invite.createdAt * 1000).toLocaleString()}
      </div>
      <ChannelGrantLine channels={invite.channels} names={channelNames} />
    </>
  );
}

/** One link's details, QR code and every action, so the list rows stay a single control. */
function InviteDetailModal({
  community,
  invite,
  issues,
  url,
  now,
  canCreate,
  channelNames,
  onDuplicate,
  onRevoke,
  onClose,
}: {
  community: ConcordCommunity;
  invite: ConcordInviteLink;
  issues: LinkIssues;
  url: string;
  now: number;
  canCreate: boolean;
  channelNames: Map<string, string>;
  onDuplicate: () => void;
  onRevoke: () => void;
  onClose: () => void;
}) {
  const [copied, copy] = useCopy();
  const [busy, setBusy] = useState<string | null>(null);
  const active = issues.state === "active";

  async function run(key: string, action: () => Promise<unknown>, success: string) {
    setBusy(key);
    try {
      await action();
      toastSuccess(success);
    } catch (e) {
      toastError(e);
    } finally {
      setBusy(null);
    }
  }

  return (
    <Modal onClose={onClose} className="max-w-lg">
      <InviteSummary invite={invite} issues={issues} now={now} channelNames={channelNames} />

      {active && (
        <div className="flex flex-col items-center gap-3 mt-5">
          <QRCode value={url} size={220} />
          <div className="font-mono text-xs break-all opacity-60 w-full">{url}</div>
        </div>
      )}

      {issues.unregistered && (
        <div className="alert alert-warning text-sm mt-4">
          <span className="flex-1">Members can't see this link, and it doesn't count toward the community being Public.</span>
          {canCreate && (
            <button
              className="btn"
              disabled={busy !== null}
              onClick={() => run("register", () => community.admin.registerInviteLink(invite.signerPubkey), "Invite link registered")}
            >
              {busy === "register" && <span className="loading loading-spinner loading-xs" />}
              Register
            </button>
          )}
        </div>
      )}
      {issues.refreshError !== undefined && (
        <div className="alert alert-error text-sm mt-4">
          <span className="flex-1">Couldn't refresh this link's bundle: {errorText(issues.refreshError)}</span>
          <button
            className="btn"
            disabled={busy !== null}
            onClick={() => run("refresh", () => community.refreshInviteBundles([invite]), "Invite link refreshed")}
          >
            {busy === "refresh" ? <span className="loading loading-spinner loading-xs" /> : <RefreshCw size={16} />}
            Retry
          </button>
        </div>
      )}

      <div className="modal-action flex-wrap">
        {issues.state !== "revoked" && (
          <button className="btn btn-ghost text-error gap-1.5 mr-auto" onClick={onRevoke}>
            <Trash2 size={16} />
            Revoke
          </button>
        )}
        {canCreate && (
          <button className="btn gap-1.5" title="Create a new link with these settings" onClick={onDuplicate}>
            <CopyPlus size={16} />
            Duplicate
          </button>
        )}
        {active ? (
          <button className="btn btn-primary gap-1.5" onClick={() => copy(url, "detail")}>
            {copied ? <Check size={16} /> : <Copy size={16} />}
            {copied ? "Copied" : "Copy link"}
          </button>
        ) : (
          <button className="btn" onClick={onClose}>
            Close
          </button>
        )}
      </div>
    </Modal>
  );
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Whether the community is joinable by link, from the aggregate Registry. */
function CommunityAccessSummary({ registered, others }: { registered?: ReadonlySet<string>; others: number }) {
  if (!registered) return null;
  return (
    <div className="flex items-center gap-2 text-sm mt-4 p-3 rounded-lg bg-base-200">
      <Link2 size={16} className="opacity-60 shrink-0" />
      {registered.size === 0 ? (
        <span>
          <span className="font-semibold">Private community.</span> No live invite links; new members can join only through
          direct invites.
        </span>
      ) : (
        <span>
          <span className="font-semibold">Public community.</span> {plural(registered.size, "live link")}
          {others > 0 && <>, including {plural(others, "link")} by other members that only their creators can manage</>}.
        </span>
      )}
    </div>
  );
}

/** Failures of the user's private Invite List itself, with the matching recovery. */
function InviteListStatus() {
  const client = useConcord();
  const invites = client.invites;
  const status = use$(invites.status$);
  const dirty = use$(invites.dirty$) ?? false;
  const list = use$(invites.event$);
  // Re-renders with entries$ after an unlock, which is when `unlocked` flips.
  use$(invites.entries$);
  const [busy, setBusy] = useState<string | null>(null);

  async function run(key: string, action: () => Promise<void>) {
    setBusy(key);
    try {
      await action();
    } catch (e) {
      toastError(e);
    } finally {
      setBusy(null);
    }
  }

  const notices: { key: string; tone: string; text: string; action: string; run: () => Promise<void> }[] = [];
  if (status?.unlockError)
    notices.push({
      key: "unlock",
      tone: "alert-error",
      text: `Couldn't decrypt your invite list: ${errorText(status.unlockError.error)}`,
      action: "Try again",
      run: () => invites.unlock(),
    });
  else if (list && !list.unlocked)
    notices.push({
      key: "unlock",
      tone: "alert-info",
      text: "Your invite list is locked. Unlock it with your signer to see links made on other devices.",
      action: "Unlock",
      run: () => invites.unlock(),
    });
  if (status?.refreshError)
    notices.push({
      key: "refresh",
      tone: "alert-warning",
      text: `Couldn't load your invite list from relays: ${errorText(status.refreshError)}`,
      action: "Retry",
      run: () => invites.refresh(),
    });
  if (dirty && status?.publishError)
    notices.push({
      key: "save",
      tone: "alert-warning",
      text: `Invite list changes aren't saved to relays yet, so your other devices can't see them: ${errorText(status.publishError)}`,
      action: "Retry",
      run: () => invites.save(),
    });

  if (!notices.length) return null;
  return (
    <div className="flex flex-col gap-2 mt-4">
      {notices.map((n) => (
        <div key={n.key} className={`alert ${n.tone} text-sm`}>
          <span className="flex-1">{n.text}</span>
          <button className="btn" disabled={busy !== null} onClick={() => run(n.key, n.run)}>
            {busy === n.key && <span className="loading loading-spinner loading-xs" />}
            {n.action}
          </button>
        </div>
      ))}
    </div>
  );
}

function RevokeWarning({
  links,
  registered,
  channelNames,
}: {
  links: ConcordInviteLink[];
  registered?: ReadonlySet<string>;
  channelNames: Map<string, string>;
}) {
  const signers = new Set(links.map((l) => l.signerPubkey));
  const lastLinks = !!registered && registered.size > 0 && [...registered].every((pk) => signers.has(pk));
  const granted = [...new Set(links.flatMap((l) => l.channels ?? []))];
  return (
    <div className="flex flex-col gap-2">
      <p>
        {links.length === 1 ? (
          <>
            <span className="font-semibold">{links[0].label || "Untitled link"}</span> will stop working.
          </>
        ) : (
          <>These links will stop working.</>
        )}{" "}
        People who already joined stay members. This can't be undone.
      </p>
      {granted.length > 0 && (
        <p className="opacity-80">
          Anyone who opened {links.length === 1 ? "this link" : "these links"} already has the keys for{" "}
          {granted.map((id) => channelNames.get(id) ?? "a private channel").join(", ")}. Rotate those channels to cut off
          access.
        </p>
      )}
      {lastLinks && (
        <div className="alert alert-warning text-sm">
          This removes the community's last live invite link. It becomes Private: new people can join only through direct
          invites.
        </div>
      )}
    </div>
  );
}

function EmptyState({
  filter,
  searching,
  total,
  canCreate,
  onCreate,
}: {
  filter: Filter;
  searching: boolean;
  total: number;
  canCreate: boolean;
  onCreate: () => void;
}) {
  const text = searching
    ? "No links match your search."
    : total === 0
      ? "You haven't created any invite links for this community."
      : filter === "active"
        ? "No active invite links."
        : filter === "expired"
          ? "No expired links."
          : "No revoked links.";
  return (
    <div className="py-12 text-center">
      <p className="text-sm opacity-60">{text}</p>
      {canCreate && !searching && filter !== "revoked" && filter !== "expired" && (
        <button className="btn btn-primary gap-1.5 mt-4" onClick={onCreate}>
          <Plus size={18} />
          Create an invite link
        </button>
      )}
    </div>
  );
}
