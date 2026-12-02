/** App-level references, scoped to the community containing the message. */
export const CHANNEL_MENTION = /<#([0-9a-f]{64})>/g;

export function channelMentionText(id: string): string {
  return `<#${id}>`;
}
