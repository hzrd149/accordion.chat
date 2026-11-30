import type { ChannelView } from "@applesauce/concord";
import { Hash, Lock, MessagesSquare } from "lucide-react";
import { isForum } from "./shared";

export function ChannelIcon({ channel, size = 16 }: { channel: ChannelView; size?: number }) {
  if (channel.private) return <Lock size={size} />;
  if (isForum(channel)) return <MessagesSquare size={size} />;
  return <Hash size={size} />;
}
