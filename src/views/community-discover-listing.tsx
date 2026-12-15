import { useEffect, useState } from "react";
import { use$, useActiveAccount } from "applesauce-react/hooks";
import { PERM } from "@applesauce/concord";
import type { ConcordCommunity, ConcordInviteLink } from "@applesauce/concord";
import { useConcord } from "../hooks/use-concord";
import { usePreview } from "../hooks/use-preview";
import { Modal } from "../components/modals";
import { ToggleCard } from "../components/ToggleCard";
import { plural } from "../components/invite-links";
import {
  communityListings, DISCOVER_LABEL, discoverShareAccess, inviteListReady, pickDiscoverLink, publicInviteBase,
} from "../helpers/discover-share";
import { listingIds } from "../helpers/discover";
import { myListings$, publishListing, retryUnlist, unlistListings, type UnlistResult } from "../services/discover-listings";
import { INVITE_HOST_PRESETS, inviteHost$, inviteHostBase, rehostInviteUrl } from "../services/invite-host";
import { toastError, toastSuccess } from "../services/toasts";

const NO_INVITES: ConcordInviteLink[] = [];
/** Where a listing's link points when the chosen invite host is not a public https origin. */
const PUBLIC_BASE = INVITE_HOST_PRESETS.find((p) => p.id === "accordion")?.base ?? "https://accordion.chat";
/** Retries of a list read that the client's own startup read superseded. */
const READ_RETRIES = 3;

/**
 * Whether the Invite List has been read (or decrypted) well enough to pick or
 * mint a Discover link. The SDK exposes no "loaded" flag, so when no list event
 * is held this runs its own `refresh()` and counts a completed one as "read,
 * none exists". A failed read sets `status$.refreshError` and keeps this false.
 */
function useInviteListReady(): boolean {
  const client = useConcord();
  const invites = client.invites;
  const status = use$(invites.status$);
  const list = use$(invites.event$);
  // `unlocked` flips on decryption, which re-emits entries$.
  use$(invites.entries$);
  const [readDone, setReadDone] = useState(false);
  const refreshFailed = status?.refreshError !== undefined;

  useEffect(() => {
    if (list || readDone || refreshFailed) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let tries = 0;
    const attempt = () => {
      invites.refresh().then(
        () => { if (!cancelled) setReadDone(true); },
        // A real failure sets refreshError (re-running this once a Retry clears it); a superseded read is retried.
        () => { if (!cancelled && tries++ < READ_RETRIES) timer = setTimeout(attempt, 1000); },
      );
    };
    attempt();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [invites, list, readDone, refreshFailed]);

  return inviteListReady({ status, list, readDone });
}

/**
 * Community settings → Invites → "Listed in Discover". Lists the community as
 * an Armada-compatible kind-3314 listing of one of your own channel-less links
 * labelled "Discover" (reused, or minted), and unlists it with a deletion of
 * every copy. Reflects only your own listings; other people's are not shown or
 * counted.
 */
export function DiscoverListingToggle({ cid, community, now }: { cid: string; community: ConcordCommunity; now: number }) {
  const client = useConcord();
  const account = useActiveAccount();
  const pubkey = account?.pubkey;
  const preview = usePreview(cid);
  const manageRoles = use$(() => community.can$(PERM.MANAGE_ROLES), [community]) ?? false;
  const createInvite = use$(() => community.can$(PERM.CREATE_INVITE), [community]) ?? false;
  const dissolved = use$(community.dissolved$) ?? false;
  const epoch = use$(community.epoch$) ?? 0;
  const invites = use$(client.invites.entries$) ?? NO_INVITES;
  const ready = useInviteListReady();
  const state = use$(() => (pubkey ? myListings$(pubkey) : undefined), [pubkey]);
  const hostId = use$(inviteHost$);
  const [dialog, setDialog] = useState<"list" | "unlist" | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** A deletion some relays refused. */
  const [partial, setPartial] = useState<UnlistResult | null>(null);

  const mine = communityListings(state?.listings ?? [], invites, cid, epoch, now);
  const listed = mine.live.length > 0;
  const access = discoverShareAccess({
    isOwner: !!pubkey && pubkey === community.material.owner,
    manageRoles,
    createInvite,
    dissolved,
    preview: !!preview,
    listed: mine.all.length > 0,
  });
  if (!account || !pubkey || !access.visible) return null;
  const signer = account.signer;
  const loading = state?.loading ?? true;

  const noteRejected = (result: UnlistResult | undefined) => setPartial(result?.rejected.length ? result : null);

  function close() {
    if (busy) return;
    setDialog(null);
    setError(null);
  }

  async function run(key: string, action: () => Promise<void>) {
    setBusy(key);
    setError(null);
    try {
      await action();
      setDialog(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  }

  /** Delete listings of dead links; a failure leaves them for "Remove old listings". */
  async function removeStale() {
    const ids = mine.stale.flatMap(listingIds);
    if (ids.length) noteRejected(await unlistListings(signer, pubkey!, ids));
  }

  const list = () => run("list", async () => {
    const base = publicInviteBase(inviteHostBase(hostId), PUBLIC_BASE);
    const invite = pickDiscoverLink(invites, cid, epoch, Math.floor(Date.now() / 1000)) ??
      await client.invites.create(cid, { base, label: DISCOVER_LABEL });
    await publishListing(signer, pubkey, rehostInviteUrl(invite.url, base));
    toastSuccess("Listed in Discover");
    await removeStale().catch(() => {});
  });

  const unlist = (revoke: boolean) => run(revoke ? "revoke" : "unlist", async () => {
    noteRejected(await unlistListings(signer, pubkey, mine.all.flatMap(listingIds)));
    if (revoke) {
      // Sequential: each revoke rewrites the same Invite List and Registry entity.
      for (const invite of mine.liveInvites) await client.invites.revoke(invite.token);
    }
    toastSuccess(revoke ? "Unlisted and link revoked" : "Unlisted from Discover");
  });

  async function act(key: string, action: () => Promise<void>) {
    setBusy(key);
    try {
      await action();
    } catch (e) {
      toastError(e);
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="mt-4 flex flex-col gap-2 max-w-[440px]">
      <ToggleCard
        checked={listed}
        disabled={loading || !ready || (!listed && !access.canList)}
        label="Listed in Discover"
        className="w-full"
        onChange={(on) => setDialog(on ? "list" : "unlist")}
      />
      {partial && (
        <div className="alert alert-warning text-sm">
          <span className="flex-1">Still listed on {plural(partial.rejected.length, "relay")}</span>
          <button
            className="btn"
            disabled={busy !== null}
            onClick={() => act("retry", async () => noteRejected(await retryUnlist(signer, pubkey, partial)))}
          >
            {busy === "retry" && <span className="loading loading-spinner loading-xs" />}
            Retry
          </button>
        </div>
      )}
      {!loading && ready && mine.stale.length > 0 && (
        <button className="btn self-start" disabled={busy !== null} onClick={() => act("stale", removeStale)}>
          {busy === "stale" && <span className="loading loading-spinner loading-xs" />}
          Remove old listings
        </button>
      )}
      {dialog && (
        <Modal onClose={close}>
          <h2 className="text-lg font-bold">{dialog === "list" ? "List in Discover?" : "Unlist from Discover?"}</h2>
          <p className="py-3 text-sm">
            {dialog === "list"
              ? "Anyone can join with this link. Unlisting hides it; only revoking the link stops it."
              : "Only revoking the link stops new joins."}
          </p>
          {error && <div className="alert alert-error text-sm mb-3">{error}</div>}
          <div className="modal-action flex-wrap">
            <button className="btn btn-ghost" disabled={busy !== null} onClick={close}>
              Cancel
            </button>
            {dialog === "list" ? (
              <button className="btn btn-primary" disabled={busy !== null} onClick={list}>
                {busy === "list" && <span className="loading loading-spinner loading-xs" />}
                List
              </button>
            ) : (
              <>
                {mine.liveInvites.length > 0 && (
                  <button className="btn btn-error" disabled={busy !== null} onClick={() => unlist(true)}>
                    {busy === "revoke" && <span className="loading loading-spinner loading-xs" />}
                    Unlist and revoke link
                  </button>
                )}
                <button className="btn btn-primary" disabled={busy !== null} onClick={() => unlist(false)}>
                  {busy === "unlist" && <span className="loading loading-spinner loading-xs" />}
                  Unlist
                </button>
              </>
            )}
          </div>
        </Modal>
      )}
    </div>
  );
}
