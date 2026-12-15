// Proactively resolve an invite link's §1 bundle so the UI can preview the
// community (name, icon, inviter) BEFORE the user commits to joining.
//
// Resolution is shared with Discover through `services/invite-bundles.ts`
// (batched, filtered bootstrap relays, self-certified bundles). Joining stays a
// separate, explicit step. Expired bundles still preview (only joining refuses),
// so we surface `expired` rather than hiding them.
import { useEffect, useState } from "react";
import { parseInviteLink } from "@applesauce/concord/helpers";
import type { InviteBundle } from "@applesauce/concord";
import { resolveBundle, type BundleState } from "../services/invite-bundles";

export type InvitePreview =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "error"; error: string }
  | { status: "ready"; bundle: InviteBundle; expired: boolean };

/** Debounce so paste-then-type doesn't fire a request per keystroke. */
const DEBOUNCE_MS = 300;

function toPreview(state: BundleState): InvitePreview {
  switch (state.status) {
    case "loading":
    case "ready":
      return state;
    case "missing":
    case "revoked":
      return { status: "error", error: "Invite not found or revoked." };
    case "invalid":
      return { status: "error", error: state.error ?? "Invite link failed verification." };
  }
}

export function useInvitePreview(link: string): InvitePreview {
  const [preview, setPreview] = useState<InvitePreview>({ status: "idle" });

  useEffect(() => {
    let cancelled = false;
    let unsubscribe: (() => void) | undefined;
    // Debounce first (paste-then-type), then do all the work — including every
    // state transition — off the synchronous effect body.
    const timer = setTimeout(() => {
      const trimmed = link.trim();
      // Only fetch once the input parses as a real invite link — a partial/typed
      // string throws, and we stay idle rather than flashing an error.
      try {
        parseInviteLink(trimmed);
      } catch {
        if (!cancelled) setPreview({ status: "idle" });
        return;
      }
      // Always refetch: a link revoked since an earlier resolve must not preview as ready.
      const subscription = resolveBundle(trimmed, { fresh: true }).subscribe({
        next: (state) => {
          if (!cancelled) setPreview(toPreview(state));
        },
        error: (e) => {
          if (!cancelled) setPreview({ status: "error", error: (e as Error).message });
        },
      });
      unsubscribe = () => subscription.unsubscribe();
    }, DEBOUNCE_MS);

    return () => {
      cancelled = true;
      clearTimeout(timer);
      unsubscribe?.();
    };
  }, [link]);

  return preview;
}
