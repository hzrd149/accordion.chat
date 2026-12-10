import { useMemo, useState } from "react";
import { CornerDownRight, Pin, X } from "lucide-react";
import { use$ } from "applesauce-react/hooks";
import type { ConcordCommunity } from "@applesauce/concord";
import type { VerifiedPin } from "@applesauce/concord/helpers";
import { PERM } from "@applesauce/concord";
import { displaySubject, getSubject, parseImeta, rumorMs } from "@applesauce/concord/helpers";
import { MessageContent } from "../../components/MessageContent";
import { UserAvatar, UserName } from "../../components/User";
import { colorFor, formatTime } from "../../helpers/util";

const NO_PINS: VerifiedPin[] = [];

/** The channel's verified pins, rendered as full messages in a side drawer. */
export function PinsPanel({ community, channelId, canWrite, onJump, onClose }: {
  community: ConcordCommunity;
  channelId: string;
  canWrite: boolean;
  onJump: (id: string) => void;
  onClose: () => void;
}) {
  const pins = use$(() => community.getChannel(channelId)?.pins$, [community, channelId]) ?? NO_PINS;
  const canPin = (use$(() => community.can$(PERM.PIN_MESSAGES), [community]) ?? false) && canWrite;
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  function unpin(id: string) {
    const channel = community.getChannel(channelId);
    if (!channel) { setError("The channel is unavailable"); return; }
    setBusy(true);
    setError("");
    // Republish from the unfiltered list so banned-author entries are preserved.
    void channel.getPins({ showBanned: true }).then((current) =>
      channel.setPins(current.filter((item) => item.rumor.id !== id).map((item) => item.entry)),
    ).catch((reason: unknown) => setError(String(reason))).finally(() => setBusy(false));
  }

  function jump(id: string) {
    onJump(id);
    // On narrow screens the drawer covers the timeline; get out of the way.
    if (window.matchMedia("(max-width: 767px)").matches) onClose();
  }

  return (
    <aside
      aria-label="Pinned messages"
      className="w-[min(32rem,42vw)] shrink-0 flex flex-col bg-base-200 min-h-0 border-l border-base-300 max-md:fixed max-md:inset-y-0 max-md:right-0 max-md:z-40 max-md:w-[min(480px,96vw)] max-md:safe-fixed-y max-md:shadow-2xl"
    >
      <div className="h-12 shrink-0 flex items-center justify-between gap-3 px-4">
        <span className="font-bold text-base-content">Pinned messages{pins.length > 0 && ` (${pins.length})`}</span>
        <button className="btn btn-ghost btn-sm btn-circle" title="Close panel" onClick={onClose}>
          <X size={18} />
        </button>
      </div>
      {error && <p role="alert" className="px-4 pb-2 text-error text-sm">{error}</p>}
      {pins.length === 0 ? (
        <div className="flex-1 min-h-0 flex flex-col items-center justify-center gap-2 text-center text-base-content/60 p-4">
          <Pin size={36} />
          <div className="text-base-content font-bold">No pinned messages.</div>
          <p className="m-0 max-w-[240px] text-[13px]">Use “Pin message” on a message to keep it here.</p>
        </div>
      ) : (
        <div className="flex-1 min-h-0 overflow-y-auto px-3 pb-4 flex flex-col gap-2">
          {pins.map((pin) => (
            <PinCard
              key={pin.rumor.id}
              pin={pin}
              community={community}
              channelId={channelId}
              busy={busy}
              onJump={() => jump(pin.rumor.id)}
              onUnpin={canPin ? () => unpin(pin.rumor.id) : undefined}
            />
          ))}
        </div>
      )}
    </aside>
  );
}

function PinCard({ pin, community, channelId, busy, onJump, onUnpin }: {
  pin: VerifiedPin;
  community: ConcordCommunity;
  channelId: string;
  busy: boolean;
  onJump: () => void;
  onUnpin?: () => void;
}) {
  const { rumor } = pin;
  const shown = pin.edit ?? rumor;
  // Mirror the timeline fold: attachments come from the original, emoji from the shown edition.
  const attachments = useMemo(() => [...parseImeta(rumor.tags).values()], [rumor]);
  const emojiTags = useMemo(() => shown.tags.filter((t) => t[0] === "emoji"), [shown]);
  const subject = getSubject(rumor);

  return (
    <div
      className="group rounded-lg border border-base-300 bg-base-100 p-3 cursor-pointer hover:border-base-content/30"
      onClick={(e) => {
        // Let links, media controls and action buttons inside the message work normally.
        if ((e.target as Element).closest("a,button,input,video,audio,summary")) return;
        onJump();
      }}
    >
      <div className="flex items-start gap-3">
        <UserAvatar pubkey={rumor.pubkey} className="w-9 h-9 mt-0.5 shrink-0" />
        <div className="min-w-0 flex-1">
          <div className="flex items-baseline gap-2">
            <span className="font-semibold truncate" style={{ color: colorFor(rumor.pubkey) }}>
              <UserName pubkey={rumor.pubkey} community={community} />
            </span>
            <span className="text-[11px] text-base-content/60 shrink-0">{formatTime(rumorMs(rumor))}</span>
            <div className="ml-auto flex shrink-0 gap-1">
              <button className="btn btn-ghost btn-xs" title="Jump to message" onClick={onJump}>
                <CornerDownRight size={14} /> Jump
              </button>
              {onUnpin && (
                <button className="btn btn-ghost btn-xs btn-circle" title="Unpin" disabled={busy} onClick={onUnpin}>
                  <X size={14} />
                </button>
              )}
            </div>
          </div>
          {subject !== undefined && <h3 className="break-words font-semibold">{displaySubject(subject)}</h3>}
          <MessageContent community={community} channelId={channelId} text={pin.text} attachments={attachments} emojiTags={emojiTags} mentionSource={rumor} />
          {pin.edited && <span className="text-[11px] text-base-content/60"> (edited)</span>}
        </div>
      </div>
    </div>
  );
}
