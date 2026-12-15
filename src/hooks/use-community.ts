import { useEffect, useState } from "react";
import { merge } from "rxjs";
import type { ConcordClient, ConcordCommunity } from "@applesauce/concord";
import { useConcord } from "./use-concord";
import { communityPreviews$, getPreview } from "../services/community-preview";

/** A joined community, or else the open preview of `cid` for this client. */
function resolve(client: ConcordClient, cid: string | undefined): ConcordCommunity | undefined {
  if (!cid) return undefined;
  const preview = getPreview(cid);
  return client.getCommunity(cid) ?? (preview?.client === client ? preview.community : undefined);
}

/**
 * Resolve the per-community engine for a community id. The manager
 * (`ConcordClient`) spins a `ConcordCommunity` up asynchronously as it folds the
 * user's Community List, so `getCommunity` may be `undefined` on first render;
 * re-resolve whenever `communities$` emits (which fires as engines are added).
 * A previewed community resolves to its read-only preview engine until joined.
 */
export function useCommunity(cid: string | undefined): ConcordCommunity | undefined {
  const client = useConcord();
  const [community, setCommunity] = useState(() => resolve(client, cid));

  useEffect(() => {
    // Both sources replay on subscribe, so this re-resolves immediately (covering
    // a cid change) and again whenever an engine or the preview changes. The
    // setState lives in the subscription callback, not the effect body.
    const sub = merge(client.communities$, communityPreviews$).subscribe(() => setCommunity(resolve(client, cid)));
    return () => sub.unsubscribe();
  }, [client, cid]);

  return community;
}
