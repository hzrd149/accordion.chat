import { useRef, useState } from "react";
import { useActiveAccount } from "applesauce-react/hooks";
import type { ConcordCommunity } from "@applesauce/concord";
import { SmilePlus } from "lucide-react";
import type { ChatMessage, ThreadComment } from "../chat/fold";
import type { Emoji } from "../helpers/emoji";
import { EmojiPicker } from "./EmojiPicker";
import { ForumVotes } from "./ForumVotes";

export function ForumReactions({ message, community, channelId, canWrite, favorites }: {
  message: ChatMessage | ThreadComment;
  community: ConcordCommunity | undefined;
  channelId: string;
  canWrite: boolean;
  favorites: Emoji[];
}) {
  const account = useActiveAccount();
  const [pickerOpen, setPickerOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const pending = useRef(false);
  const disabled = !canWrite || !account || !community || busy || message.deleted;

  async function react(reaction: string | Emoji) {
    const channel = community?.getChannel(channelId);
    if (disabled || !channel || pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try { await channel.react(message.raw, reaction); }
    catch (err) { setError(String(err)); }
    finally { pending.current = false; setBusy(false); }
  }

  return (
    <div className="flex flex-wrap items-center gap-1">
      <ForumVotes message={message} community={community} channelId={channelId} canWrite={canWrite} />
      {message.reactions.filter(({ emoji }) => emoji !== "+" && emoji !== "-").map((reaction) => (
        <button type="button" key={reaction.emoji}
          className={`btn h-8 min-h-8 gap-1 rounded-md px-2 text-base font-normal shadow-none ${account && reaction.authors.includes(account.pubkey) ? "border-primary/30 bg-primary/10" : "btn-ghost text-base-content/60"}`}
          aria-label={`React with ${reaction.emoji}, ${reaction.count} reactions`}
          aria-pressed={Boolean(account && reaction.authors.includes(account.pubkey))}
          disabled={disabled}
          onClick={() => react(reaction.url
            ? { shortcode: reaction.emoji.replace(/^:|:$/g, ""), url: reaction.url }
            : reaction.emoji)}>
          {reaction.url
            ? <img className="h-4 w-auto object-contain" src={reaction.url} alt={reaction.emoji} loading="lazy" />
            : reaction.emoji}
          <span>{reaction.count}</span>
        </button>
      ))}
      {canWrite && !message.deleted && <span className="relative inline-flex">
        <button type="button" className="btn btn-ghost h-8 min-h-8 w-8 rounded-md p-0 text-base-content/50 shadow-none" title="Add reaction"
          aria-label="Add reaction" aria-expanded={pickerOpen} aria-haspopup="menu"
          disabled={disabled} onClick={() => setPickerOpen((open) => !open)}>
          <SmilePlus size={16} />
        </button>
        {pickerOpen && !disabled && <EmojiPicker regularSize favorites={favorites} onPick={react}
          onClose={() => setPickerOpen(false)} />}
      </span>}
      {error && <span role="alert" className="text-base text-error">{error}</span>}
    </div>
  );
}
