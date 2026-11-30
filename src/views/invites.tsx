import { useState } from "react";
import type { ReactNode } from "react";
import { Inbox, KeyRound, RefreshCw } from "lucide-react";
import { use$ } from "applesauce-react/hooks";
import { useNavigate } from "react-router";
import type { ConcordDirectInvite } from "@applesauce/concord/casts";
import { useConcord } from "../hooks/use-concord";
import { useInvites } from "../hooks/use-invites";
import { activeConcordAutomation } from "../services/concord-automation";
import { UserAvatar, UserName } from "../components/User";

/**
 * The Direct Invites (CORD-05 §6) page: a normal in-shell view (the community
 * rail stays put) listing the pending invites the user has been handed directly
 * (gift-wrapped to their npub). Accepting keeps the keys and joins the
 * community; dismissing hides the invite locally (the keys are discarded, per
 * spec — decline = forget). Manual check/unlock buttons appear only when the
 * watcher is not running or pending wraps are not being unlocked automatically.
 */
export function InvitesView({ mobileNav }: { mobileNav: ReactNode }) {
  const client = useConcord();
  const { invites, pending } = useInvites();
  const receiver = client.giftWrapReceiver;
  const watching = use$(() => receiver?.lifecycle$, [receiver]) === "running";
  const receiveFailed = (use$(client.directInviteStatus$)?.receiveErrors?.length ?? 0) > 0;
  const [busy, setBusy] = useState<"check" | "unlock" | null>(null);
  const [error, setError] = useState<string>();

  async function run(action: "check" | "unlock") {
    if (busy) return;
    setBusy(action);
    setError(undefined);
    try {
      if (action === "check") await client.giftWrapReceiver?.loadHistory();
      else await client.readPendingDirectInvites();
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(null);
    }
  }

  const showCheck = !watching;
  const showUnlock = pending > 0 && (!activeConcordAutomation.autoUnlock || receiveFailed);

  return (
    <div className="flex-1 flex flex-col min-w-0 bg-base-100">
      <div className="h-12 safe-topbar flex items-center px-4 gap-2 border-b border-base-300 shadow-sm shrink-0">
        {mobileNav}
        <Inbox size={20} className="text-base-content/60" />
        <span className="font-semibold text-base-content">Invites</span>
        {invites.length > 0 && <span className="badge badge-primary badge-sm">{invites.length}</span>}
      </div>

      <div className="flex-1 overflow-y-auto p-6 md:p-10">
        <div className="max-w-[680px] mx-auto">

          {error && <div className="alert alert-error text-sm mb-4">{error}</div>}

          {(showCheck || showUnlock) && (
            <div className="flex flex-wrap gap-2 mb-4">
              {showUnlock && (
                <button className="btn btn-primary btn-sm gap-2" onClick={() => run("unlock")} disabled={busy !== null}>
                  <KeyRound size={16} />
                  {busy === "unlock" ? "Unlocking…" : `Unlock ${pending} pending ${pending === 1 ? "invite" : "invites"}`}
                </button>
              )}
              {showCheck && (
                <button className="btn btn-sm gap-2" onClick={() => run("check")} disabled={busy !== null}>
                  <RefreshCw size={16} className={busy === "check" ? "animate-spin" : ""} />
                  {busy === "check" ? "Checking…" : "Check for invites"}
                </button>
              )}
            </div>
          )}

          {invites.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-3 text-center text-base-content/60 py-20">
              <Inbox size={44} />
              <div className="text-base-content font-bold">No pending invites</div>
            </div>
          ) : (
            <div className="flex flex-col gap-3">
              {invites.map((invite) => (
                <InviteRow key={invite.id} invite={invite} />
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function InviteRow({ invite }: { invite: ConcordDirectInvite }) {
  const client = useConcord();
  const navigate = useNavigate();
  const bundle = invite.bundle;
  // Invite previews are not joined communities; only SDK-authorized images render.
  const [busy, setBusy] = useState<"accept" | "dismiss" | null>(null);
  const [error, setError] = useState("");

  // A valid invite always carries a bundle (invites$ only surfaces valid ones),
  // but guard defensively.
  const name = bundle?.name ?? "Encrypted community";

  async function accept() {
    if (!bundle || busy) return;
    setBusy("accept");
    setError("");
    try {
      const community = await client.joinByBundle(bundle);
      // Once joined, drop the invite from the list too (decline-after-join is
      // moot; keeping it would re-offer a community we're already in).
      await client.dismissDirectInvite(invite);
      navigate(`/c/${community.communityId}`);
    } catch (e) {
      setError((e as Error).message);
      setBusy(null);
    }
  }

  async function dismiss() {
    if (busy) return;
    setBusy("dismiss");
    try {
      await client.dismissDirectInvite(invite);
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="flex items-center gap-3 p-3 rounded-box bg-base-200 border border-base-300 max-sm:flex-col max-sm:items-stretch">
      <div className="flex min-w-0 items-center gap-3">
        <div className="w-12 h-12 shrink-0 rounded-2xl bg-base-300 overflow-hidden flex items-center justify-center font-semibold text-lg">
          {name.slice(0, 2).toUpperCase()}
        </div>
        <div className="min-w-0 flex-1">
          <div className="font-semibold truncate">{name}</div>
          <div className="text-[11px] opacity-60 truncate flex items-center gap-1 mt-0.5">
            <UserAvatar pubkey={invite.inviter} className="w-4 h-4" />
            invited by <UserName pubkey={invite.inviter} />
          </div>
          {error && <div className="text-error text-[11px] mt-0.5">{error}</div>}
        </div>
      </div>
      <div className="flex items-center gap-2 shrink-0 max-sm:justify-end">
        <button className="btn btn-ghost btn-sm" onClick={dismiss} disabled={busy !== null}>
          {busy === "dismiss" ? "…" : "Dismiss"}
        </button>
        <button className="btn btn-primary btn-sm" onClick={accept} disabled={busy !== null}>
          {busy === "accept" ? "Joining…" : "Accept"}
        </button>
      </div>
    </div>
  );
}
