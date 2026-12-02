import { useRef, useState } from "react";
import { useActiveAccount } from "applesauce-react/hooks";
import type { ConcordCommunity } from "@applesauce/concord";
import { ArrowDown, ArrowUp } from "lucide-react";
import type { ChatMessage, ThreadComment } from "../chat/fold";
import { toggleVote } from "../chat/votes";

export function ForumVotes({ message, community, channelId, canWrite }: {
  message: ChatMessage | ThreadComment;
  community: ConcordCommunity | undefined;
  channelId: string;
  canWrite: boolean;
}) {
  const account = useActiveAccount();
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const up = message.reactions.find((reaction) => reaction.emoji === "+");
  const down = message.reactions.find((reaction) => reaction.emoji === "-");
  const score = (up?.count ?? 0) - (down?.count ?? 0);

  async function vote(direction: "+" | "-") {
    const channel = community?.getChannel(channelId);
    if (!channel || !account || !canWrite || pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try { await toggleVote(channel, message.raw, account.pubkey, direction); }
    catch (err) { setError(String(err)); }
    finally { pending.current = false; setBusy(false); }
  }

  return (
    <div className="flex flex-wrap items-center gap-1">
      <div role="group" aria-label="Post votes" className="inline-flex items-center text-base-content/60">
        <button type="button" className={`btn btn-ghost h-8 min-h-8 w-8 rounded-md p-0 shadow-none ${account && up?.authors.includes(account.pubkey) ? "text-primary" : ""}`}
          aria-label="Upvote" aria-pressed={Boolean(account && up?.authors.includes(account.pubkey))}
          disabled={!canWrite || !account || !community || busy || message.deleted} onClick={() => vote("+")}>
          <ArrowUp size={16} />
        </button>
        <span className="min-w-5 text-center text-base tabular-nums" aria-label={`Score: ${score}`} aria-live="polite"
          title={`${up?.count ?? 0} upvotes, ${down?.count ?? 0} downvotes`}>{score}</span>
        <button type="button" className={`btn btn-ghost h-8 min-h-8 w-8 rounded-md p-0 shadow-none ${account && down?.authors.includes(account.pubkey) ? "text-primary" : ""}`}
          aria-label="Downvote" aria-pressed={Boolean(account && down?.authors.includes(account.pubkey))}
          disabled={!canWrite || !account || !community || busy || message.deleted} onClick={() => vote("-")}>
          <ArrowDown size={16} />
        </button>
      </div>
      {error && <span role="alert" className="text-base text-error">{error}</span>}
    </div>
  );
}
