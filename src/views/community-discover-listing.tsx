import { useState } from "react";
import { use$, useActiveAccount } from "applesauce-react/hooks";
import { PERM } from "@applesauce/concord";
import type { ConcordCommunity, ConcordInviteLink } from "@applesauce/concord";
import { useConcord } from "../hooks/use-concord";
import { usePreview } from "../hooks/use-preview";
import { Modal } from "../components/modals";
import { ToggleCard } from "../components/ToggleCard";
import { communityListings, discoverShareAccess, pickDiscoverLink } from "../helpers/discover-share";
import { listingIds } from "../helpers/discover";
import { myListings$, publishListing, unlistListings } from "../services/discover-listings";
import { inviteHost$, inviteHostBase, rehostInviteUrl } from "../services/invite-host";
import { toastSuccess } from "../services/toasts";

const NO_INVITES: ConcordInviteLink[] = [];

/**
 * Community settings → Invites → "Listed in Discover". Lists the community as
 * an Armada-compatible kind-3314 listing of one of your own channel-less links
 * (reused, or minted), and unlists it with a deletion of every copy. Reflects
 * only your own listings; other people's are not shown or counted.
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
  const state = use$(() => (pubkey ? myListings$(pubkey) : undefined), [pubkey]);
  const hostId = use$(inviteHost$);
  const [dialog, setDialog] = useState<"list" | "unlist" | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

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

  const list = () => run("list", async () => {
    const invite = pickDiscoverLink(invites, cid, epoch, Math.floor(Date.now() / 1000)) ??
      await client.invites.create(cid, { base: inviteHostBase(hostId), label: "Discover" });
    await publishListing(signer, pubkey, rehostInviteUrl(invite.url, inviteHostBase(hostId)));
    toastSuccess("Listed in Discover");
  });

  const unlist = (revoke: boolean) => run(revoke ? "revoke" : "unlist", async () => {
    await unlistListings(signer, pubkey, mine.all.flatMap(listingIds));
    if (revoke) {
      // Sequential: each revoke rewrites the same Invite List and Registry entity.
      for (const invite of mine.liveInvites) await client.invites.revoke(invite.token);
    }
    toastSuccess(revoke ? "Unlisted and link revoked" : "Unlisted from Discover");
  });

  return (
    <div className="mt-4">
      <ToggleCard
        checked={listed}
        disabled={(state?.loading ?? true) || (!listed && !access.canList)}
        label="Listed in Discover"
        onChange={(on) => setDialog(on ? "list" : "unlist")}
      />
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
