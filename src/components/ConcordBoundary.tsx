import { use$ } from "applesauce-react/hooks";
import type { ReactNode } from "react";
import { concordState$, retryConcord } from "../services/concord";

/** Presentation only: the service owns clients even while this UI is unmounted. */
export function ConcordBoundary({ children }: { children: ReactNode }) {
  const state = use$(concordState$);
  if (!state) return null;
  return <>
    {state.error && (
      <div role="alert" className="alert alert-error fixed top-3 left-1/2 -translate-x-1/2 z-50 max-w-lg">
        <span>Could not start your communities: {state.error}</span>
        <button className="btn btn-sm" disabled={state.status === "starting"} onClick={retryConcord}>Retry</button>
      </div>
    )}
    {state.client && children}
  </>;
}
