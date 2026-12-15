import { use$ } from "applesauce-react/hooks";
import { communityPreviews$ } from "../services/community-preview";
import type { CommunityPreview } from "../services/community-preview";
import { useConcord } from "./use-concord";

/** This client's open previews, in the order they were opened. Joined communities never match. */
export function usePreviews(): CommunityPreview[] {
  const client = useConcord();
  const previews = use$(communityPreviews$);
  if (!previews) return [];
  return [...previews.values()].filter((preview) =>
    preview.client === client && !client.getCommunity(preview.community.communityId));
}

/** The open preview of `cid` for this client, unless `cid` is joined. */
export function usePreview(cid: string | undefined): CommunityPreview | undefined {
  const client = useConcord();
  const previews = use$(communityPreviews$);
  const preview = cid ? previews?.get(cid) : undefined;
  if (!preview || preview.client !== client) return undefined;
  if (client.getCommunity(cid!)) return undefined;
  return preview;
}
