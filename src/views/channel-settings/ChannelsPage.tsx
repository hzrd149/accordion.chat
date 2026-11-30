import { PERM } from "@applesauce/concord";
import { use$ } from "applesauce-react/hooks";
import { useCommunity } from "../../hooks/use-community";
import { ChannelDashboard } from "./ChannelDashboard";
import { ChannelManager } from "./ChannelManager";

/** Community settings → Channels: a manager for Manage Channels holders, a read-only dashboard for everyone else. */
export function ChannelsPage({ cid }: { cid: string }) {
  const community = useCommunity(cid);
  const dissolved = use$(community?.dissolved$) ?? false;
  const canManage = use$(() => community?.can$(PERM.MANAGE_CHANNELS), [community]) ?? false;
  return canManage && !dissolved ? <ChannelManager cid={cid} /> : <ChannelDashboard cid={cid} />;
}
