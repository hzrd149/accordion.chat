import type { ChannelMetadata, ChannelView, PermName } from "@applesauce/concord";

/** Permissions a channel overwrite can decide (CORD-04 §8 bits 13–22), in display order. */
export const CHANNEL_PERMS: { perm: PermName; label: string; hint: string }[] = [
  { perm: "VIEW_CHANNEL", label: "View channel", hint: "See the channel and read new messages" },
  { perm: "READ_MESSAGE_HISTORY", label: "Read history", hint: "Scroll back through earlier messages" },
  { perm: "SEND_MESSAGES", label: "Send messages", hint: "Post in the channel" },
  { perm: "SEND_IN_THREADS", label: "Reply in threads", hint: "Post replies inside threads" },
  { perm: "ATTACH_FILES", label: "Attach files", hint: "Upload images and files" },
  { perm: "ADD_REACTIONS", label: "Add reactions", hint: "React to messages with emoji" },
  { perm: "CONNECT", label: "Join calls", hint: "Connect to the channel's voice call" },
  { perm: "SPEAK", label: "Speak", hint: "Talk in the call" },
  { perm: "VIDEO", label: "Share video", hint: "Turn on camera or share screen" },
  { perm: "PRIORITY_SPEAKER", label: "Priority speaker", hint: "Be heard over others in calls" },
];

export const NO_CHANNEL_VIEWS: ChannelView[] = [];

/** A channel's display name; sealed private metadata we can't open has none. */
export function channelLabel(channel: ChannelMetadata): string {
  return channel.name || (channel.private ? "Private channel" : "unnamed");
}

/** Normalize a typed channel name the same way channel creation does. */
export function channelSlug(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, "-");
}

export function isForum(channel: ChannelMetadata | ChannelView): boolean {
  return ("view" in channel && channel.view === "forum");
}

export const utf8Length = (text: string) => new TextEncoder().encode(text).length;

export const TOPIC_MAX_BYTES = 1024;
