import { use$ } from "applesauce-react/hooks";
import { RefreshCw } from "lucide-react";
import { concordState$, syncCommunityKeys } from "../services/concord";

/** The list write's own action state, not a history of unrelated SDK failures. */
export function CommunityListSyncStatus({ pending }: { pending: boolean }) {
  const state = use$(concordState$);
  if (!state || (!pending && !state.syncing && !state.syncError)) return null;
  return <>
    {state.syncError && <span role="alert" className="text-sm text-error wrap-anywhere">
      Key sync failed: {state.syncError}
    </span>}
    <button className="btn btn-xs" disabled={state.syncing} onClick={() => void syncCommunityKeys()}>
      <RefreshCw size={12} className={state.syncing ? "motion-safe:animate-spin" : undefined} aria-hidden="true" />
      {state.syncing ? "Syncing keys…" : "Sync keys"}
    </button>
  </>;
}
