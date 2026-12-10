import type { ConcordCommunity } from "@applesauce/concord";

/** Add a message's original proof (`channel.pinEntry`) to the channel's Pin List, keeping banned-author entries. */
export async function pinMessage(community: ConcordCommunity, channelId: string, messageId: string) {
  const channel = community.getChannel(channelId);
  if (!channel) throw new Error("The channel is unavailable");
  const current = await channel.getPins({ showBanned: true });
  if (current.some((pin) => pin.rumor.id === messageId)) return;
  const entry = await channel.pinEntry(messageId);
  await channel.setPins([...current.map((pin) => pin.entry), entry]);
}
