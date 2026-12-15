import { use$ } from "applesauce-react/hooks";
import { communityPreview$ } from "../services/community-preview";
import type { CommunityPreview } from "../services/community-preview";
import { useConcord } from "./use-concord";

/** The open preview, or only the preview of `cid` when given. Joined communities never match. */
export function usePreview(cid?: string): CommunityPreview | undefined {
  const client = useConcord();
  const preview = use$(communityPreview$);
  if (!preview || preview.client !== client) return undefined;
  if (cid !== undefined && preview.community.communityId !== cid) return undefined;
  if (client.getCommunity(preview.community.communityId)) return undefined;
  return preview;
}
