import type { RefoundingResult } from "@applesauce/concord";

/** A short warning when a Refounding left retained members without a private channel's new key, else undefined. */
export function unrekeyedWarning(result: Pick<RefoundingResult, "unrekeyedMembers"> | undefined): string | undefined {
  const gaps = result?.unrekeyedMembers?.filter(({ members }) => members.length) ?? [];
  if (!gaps.length) return undefined;
  const members = new Set(gaps.flatMap(({ members }) => members)).size;
  return `${members} ${members === 1 ? "member" : "members"} lost access to ${gaps.length} private ${gaps.length === 1 ? "channel" : "channels"}`;
}
