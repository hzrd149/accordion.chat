import type { ConcordCommunity } from "@applesauce/concord";
import { use$ } from "applesauce-react/hooks";
import { Link } from "react-router";

export function ChannelMention({ community, id, link = false }: {
  community?: ConcordCommunity;
  id: string;
  link?: boolean;
}) {
  const channels = use$(community?.channelViews$);
  const channel = channels?.find((c) => c.channel_id === id);
  const available = channel?.accessible === true;
  const label = available ? `#${channel.name}` : "#unavailable-channel";
  const className = "text-primary bg-primary/15 rounded px-0.5 font-medium";
  return link && available && community ? (
    <Link className={`${className} hover:underline`}
      to={`/c/${community.material.community_id}/${id}`}
      onClick={(event) => event.stopPropagation()}>{label}</Link>
  ) : <span className={className}>{label}</span>;
}
