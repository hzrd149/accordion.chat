// The body of an inline invite card (`InviteCard` lazy-loads it once on screen):
// the community the link unlocks, with Preview and Join (or Open once joined).
// The bundle is resolved through the shared batched resolver and never persisted.
// Actions go through local routes and services only; the link's own host is
// never offered as an external link.
import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { use$ } from "applesauce-react/hooks";
import { Eye, Link2Off, Loader2 } from "lucide-react";
import { getInviteBundleExpiry } from "@applesauce/concord/helpers";
import type { InviteBundle } from "@applesauce/concord";
import { useConcord } from "../hooks/use-concord";
import { CARD_HINT_LIMIT, resolveBundle } from "../services/invite-bundles";
import { openPreview } from "../services/community-preview";
import { nextSignerRequestId, signerRequests$ } from "../services/signer-activity";
import { describeJoinError } from "./modals";
import { UserAvatar, UserName } from "./User";
import { INVITE_CARD_FRAME as FRAME, InviteCardSkeleton } from "./InviteCard";

export default function InviteCardView({ link }: { link: string }) {
  // Automatic resolution for whoever reads the message: dial only a few of the link's relay hints.
  const state = use$(() => resolveBundle(link, { hintLimit: CARD_HINT_LIMIT }), [link]);

  if (!state || state.status === "loading") return <InviteCardSkeleton />;

  if (state.status !== "ready")
    return (
      <div className={`${FRAME} flex items-center gap-2 text-sm text-base-content/60`} data-invite-card>
        <Link2Off className="size-4 shrink-0" aria-hidden="true" />
        {state.status === "revoked" ? "Invite revoked" : state.status === "missing" ? "Invite not found" : "Invalid invite"}
      </div>
    );

  return <ReadyInviteCard link={link} bundle={state.bundle} expired={state.expired} />;
}

function ReadyInviteCard({ link, bundle, expired }: {
  link: string;
  bundle: InviteBundle;
  expired: boolean;
}) {
  const client = useConcord();
  const navigate = useNavigate();
  const cid = bundle.community_id;
  const communities = use$(client.communities$);
  const joined = !!communities?.some(({ material }) => material.community_id === cid);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const mounted = useRef(true);
  useEffect(() => () => { mounted.current = false; }, []);

  // Attribution is the inviter's hex pubkey when set by createInvite.
  const inviter = /^[0-9a-f]{64}$/.test(bundle.creator_npub ?? "") ? bundle.creator_npub : undefined;
  const expiry = getInviteBundleExpiry(bundle);

  async function join() {
    if (busy) return;
    setBusy(true);
    setError("");
    const startId = nextSignerRequestId();
    try {
      // Joining by the link refetches the newest bundle, so a revocation since the card resolved is honored.
      const community = await client.joinByLink(link);
      if (mounted.current) navigate(`/c/${community.communityId}`);
    } catch (e) {
      const rejected = signerRequests$.value.find((request) => request.id >= startId && request.status === "failed");
      if (mounted.current) {
        setError(describeJoinError(e, rejected));
        setBusy(false);
      }
    }
  }

  return (
    <div className={FRAME} onClick={(e) => e.stopPropagation()} data-invite-card>
      <div className="flex items-center gap-3">
        <div className="size-12 shrink-0 rounded-2xl bg-gradient-to-br from-primary/25 to-base-300 flex items-center justify-center font-bold text-lg" aria-hidden="true">
          {bundle.name.slice(0, 2).toUpperCase()}
        </div>
        <div className="min-w-0 flex-1">
          <div className="font-semibold truncate">{bundle.name}</div>
          {inviter && (
            <div className="text-xs text-base-content/70 flex items-center gap-1.5 min-w-0" title="Invited by">
              <UserAvatar pubkey={inviter} className="w-4 h-4 shrink-0" />
              <span className="truncate"><UserName pubkey={inviter} /></span>
            </div>
          )}
          {expired
            ? <div className="text-xs text-error">Expired</div>
            : expiry !== undefined && (
              <div className="text-xs text-base-content/60">
                Expires {new Date(expiry * 1000).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}
              </div>
            )}
        </div>
      </div>
      {bundle.description && (
        <p className="mt-2 text-sm text-base-content/80 line-clamp-2 break-words">{bundle.description}</p>
      )}
      {joined ? (
        <div className="mt-3 flex">
          <button type="button" className="btn flex-1" onClick={() => navigate(`/c/${cid}`)}>Open</button>
        </div>
      ) : !expired && (
        <div className="mt-3 flex gap-2">
          <button type="button" className="btn flex-1" disabled={busy}
            onClick={() => navigate(`/c/${openPreview(client, bundle, link)}`)}>
            <Eye size={18} aria-hidden="true" />
            Preview
          </button>
          <button type="button" className="btn btn-primary flex-1" disabled={busy} onClick={join}>
            {busy ? <><Loader2 size={18} className="animate-spin" aria-hidden="true" /> Joining…</> : "Join"}
          </button>
        </div>
      )}
      {error && <p role="alert" className="mt-2 text-xs text-error">{error}</p>}
    </div>
  );
}
