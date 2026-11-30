// Descriptive Concord status surfaces (built on the package's `status$`
// observables). Two views of the same signal:
//   • ClientStatusRailIndicator — the whole client at a glance (always-visible
//     dot at the bottom of the community rail).
//   • CommunityStatusDot — a per-community sync/connection dot, overlaid on a
//     rail icon.
import { use$ } from "applesauce-react/hooks";
import { useState } from "react";
import { Loader2, RefreshCw } from "lucide-react";
import type { ConcordClientStatus, ConcordCommunityStatus } from "@applesauce/concord";
import { useConcord } from "../hooks/use-concord";
import { useCommunity } from "../hooks/use-community";
import { concordState$ } from "../services/concord";

// A DaisyUI semantic tone → the literal background class for a status dot. Kept
// literal (not interpolated) so Tailwind never purges these utilities.
type Tone = "success" | "info" | "warning" | "error" | "ghost";
const DOT_BG: Record<Tone, string> = {
  success: "bg-success",
  info: "bg-info",
  warning: "bg-warning",
  error: "bg-error",
  ghost: "bg-base-content/30",
};

interface Derived {
  tone: Tone;
  label: string;
  /** Animate the dot (a sync/startup in progress). */
  spin: boolean;
  /** The longer tooltip / detail line. */
  detail: string;
}

/** Fold a whole-client status snapshot into a single visual state. */
function deriveClient(s: ConcordClientStatus): Derived {
  if (s.phase !== "ready") return { tone: "info", label: "Starting…", spin: true, detail: "Starting up…" };
  const counts = `${s.live} of ${s.communities} communities ready for live sync${s.syncing ? ` · ${s.syncing} starting` : ""}`;
  if (!s.connected) return { tone: "ghost", label: "Offline", spin: false, detail: `Offline · ${counts}` };
  if (s.syncing > 0) return { tone: "info", label: "Syncing…", spin: true, detail: counts };
  return { tone: "success", label: "Connected", spin: false, detail: counts };
}

/** Fold a single community's status snapshot into a single visual state. */
function deriveCommunity(s: ConcordCommunityStatus): Derived {
  if (s.error) return { tone: "error", label: "Error", spin: false, detail: s.error };
  if (s.phase === "dissolved") return { tone: "error", label: "Dissolved", spin: false, detail: "Community dissolved" };
  if (s.phase === "removed") return { tone: "ghost", label: "Removed", spin: false, detail: "No longer a member" };
  if (!s.connected) return { tone: "ghost", label: "Offline", spin: false, detail: "Not connected" };
  if (s.phase !== "live") return { tone: "info", label: "Syncing…", spin: true, detail: "Preparing current keys and live sync…" };
  return { tone: "success", label: "Live", spin: false, detail: "Live sync ready; message history loads separately" };
}

/** A colored status dot; spins a small loader overlay while `spin` is set. */
function StatusDot({ tone, spin, className = "" }: { tone: Tone; spin: boolean; className?: string }) {
  if (spin)
    return <Loader2 className={`animate-spin text-info ${className}`} size={12} strokeWidth={3} aria-hidden="true" />;
  return <span className={`inline-block rounded-full ${DOT_BG[tone]} ${className}`} aria-hidden="true" />;
}

/** Open the synchronization view from the community rail. */
export function ClientStatusRailIndicator({ active, onClick }: { active: boolean; onClick: () => void }) {
  const client = useConcord();
  const status = use$(client.status$);
  const keys = use$(concordState$);
  const dirty = use$(client.communityListDirty$);
  const derived: Derived | undefined = keys?.syncError
    ? { tone: "error", label: "Community key sync failed", detail: keys.syncError, spin: false }
    : keys?.syncing
    ? { tone: "info", label: "Syncing community keys…", detail: "Publishing community keys to your other devices", spin: true }
    : dirty
    ? { tone: "warning", label: "Community key changes pending", detail: "Community keys have changes waiting to sync", spin: false }
    : status && deriveClient(status);

  return (
    <button
      type="button"
      className={`relative flex size-12 items-center justify-center transition-all hover:rounded-2xl hover:bg-primary hover:text-primary-content ${
        active ? "rounded-2xl bg-primary text-primary-content" : "rounded-3xl bg-base-200 text-base-content/60"
      }`}
      aria-label="Synchronization"
      aria-current={active ? "page" : undefined}
      title={derived ? `Synchronization · ${derived.label} · ${derived.detail}` : "Synchronization"}
      onClick={onClick}
    >
      <RefreshCw size={20} className={derived?.spin ? "animate-spin" : undefined} aria-hidden="true" />
      {derived && !derived.spin && <StatusDot tone={derived.tone} spin={false} className="absolute bottom-1.5 right-1.5 size-2 ring-2 ring-base-300" />}
    </button>
  );
}

/** A per-community dot for the rail icon overlay. `undefined` renders nothing. */
export function CommunityStatusDot({ cid }: { cid: string }) {
  const community = useCommunity(cid);
  const [retrying, setRetrying] = useState(false);
  const status = use$(() => community?.status$, [community]);
  if (!status) return null;
  const d = deriveCommunity(status);
  // A live community is the steady state — no dot, to keep the
  // rail quiet; only surface the states worth noticing.
  if (d.tone === "success") return null;
  return (
    <button
      type="button"
      disabled={!status.error || retrying}
      aria-label={status.error ? "Retry community sync" : d.label}
      onClick={() => {
        if (!community) return;
        setRetrying(true);
        void community.start().catch((error: unknown) => console.warn("Community retry failed", error))
          .finally(() => setRetrying(false));
      }}
      className="absolute -bottom-0.5 -right-0.5 flex items-center justify-center w-4 h-4 rounded-full bg-base-300 ring-2 ring-base-300"
      title={`${d.label} — ${d.detail}${status.error ? " · Click to retry" : ""}`}
    >
      <StatusDot tone={d.tone} spin={d.spin || retrying} className="w-2 h-2" />
    </button>
  );
}
