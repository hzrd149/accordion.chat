import type { ChannelMetadata, JoinMaterial } from "@applesauce/concord";
import { deriveChannelKeys, deriveConcordKeys, type PlaneInfo } from "@applesauce/concord/helpers";

/** A human-readable name for one read stream; never a raw address. */
export type PlaneLabel = { name: string; detail?: string };

/** Map read-stream addresses to readable names using the public key derivations. */
export function planeLabels(material: JoinMaterial, channels: readonly ChannelMetadata[]): Map<string, PlaneLabel> {
  const names = new Map<string, string>(material.channels.map(({ id, name }) => [id, name]));
  for (const channel of channels) names.set(channel.channel_id, channel.name);

  const planes = new Map<string, PlaneInfo>();
  try {
    for (const [author, info] of deriveConcordKeys(material, channels).planes) planes.set(author, info);
  } catch {
    // Keep whatever else resolves; unlabeled reads fall back to a generic name.
  }
  for (const channel of material.channels) {
    try {
      for (const [author, info] of deriveChannelKeys(material, channel).planes) if (!planes.has(author)) planes.set(author, info);
    } catch {
      // A malformed held key leaves that channel's reads unlabeled.
    }
  }

  const labels = new Map<string, PlaneLabel>();
  for (const [author, info] of planes) labels.set(author, labelFor(info, names));
  return labels;
}

function labelFor(info: PlaneInfo, names: ReadonlyMap<string, string>): PlaneLabel {
  const channel = info.channelId ? `#${names.get(info.channelId) ?? "Unknown channel"}` : undefined;
  switch (info.type) {
    case "control": return { name: "Community settings" };
    case "guestbook": return { name: "Member list" };
    case "dissolved": return { name: "Dissolution notice" };
    case "channel": return { name: channel ?? "Channel messages" };
    case "rekey": return { name: channel ?? "Community", detail: "Key rotation" };
    case "channel-access": return { name: channel ?? "Channel", detail: "Access" };
    case "channel-bootstrap": return { name: channel ?? "Channel", detail: "Setup" };
    default: return { name: "Other data" };
  }
}

/** Readable names for the rumor kinds a community carries. */
const KIND_LABELS: Record<number, string> = {
  5: "Deletion",
  7: "Reaction",
  9: "Message",
  11: "Thread",
  1111: "Reply",
  1740: "Timer notice",
  3302: "Edit",
  3303: "Key rotation",
  3306: "Join or leave",
  3308: "Community update",
  3309: "Kick",
  3310: "App",
  3312: "Snapshot",
  3314: "Timeout",
  3315: "Nickname",
};

export function rumorKindLabel(kind: number): string {
  return KIND_LABELS[kind] ?? `Event (kind ${kind})`;
}
