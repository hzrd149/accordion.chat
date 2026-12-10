import { use$ } from "applesauce-react/hooks";
import {
  ConcordChannelNotReadyError,
  type ConcordChannelWriteAction,
  type ConcordChannelWriteReadiness,
  type ConcordChannelWriteReason,
  type ConcordCommunity,
} from "@applesauce/concord";

/**
 * Whether this channel's shared write dependencies are in place for `action` (Concord `writeReadiness$`).
 * Advisory: every send is checked again by the SDK before it goes out. Undefined until the first emission.
 */
export function useWriteReadiness(
  community: ConcordCommunity | undefined,
  channelId: string,
  action: ConcordChannelWriteAction,
): ConcordChannelWriteReadiness | undefined {
  return use$(() => community?.getChannel(channelId)?.writeReadiness$(action), [community, channelId, action]);
}

/** A refusal that won't clear by waiting: the composer is replaced by a notice. */
export function writeRefused(readiness: ConcordChannelWriteReadiness | undefined): readiness is { ready: false; reason: "denied" | "unavailable" } {
  return readiness?.ready === false && (readiness.reason === "denied" || readiness.reason === "unavailable");
}

/** Short text for why a channel can't be written to yet (or at all). */
export function writeReasonText(reason: ConcordChannelWriteReason): string {
  switch (reason) {
    case "loading": return "Connecting…";
    case "authority": return "Checking permissions…";
    case "read-key": return "Waiting for this channel's key…";
    case "writer-key": return "Waiting for your writer key…";
    case "denied": return "You don't have permission to post here.";
    case "unavailable": return "This channel isn't available.";
  }
}

/** The composer's message for a failed send; a readiness refusal means nothing was sent and the draft is kept. */
export function sendErrorText(err: unknown): string | undefined {
  if (err instanceof ConcordChannelNotReadyError) return `Not sent: ${writeReasonText(err.reason).replace(/…$/, "")}. Your message is kept; send it again when the channel is ready.`;
  return undefined;
}
