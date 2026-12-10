import { useEffect, useRef, useState } from "react";
import { CornerDownRight, Loader2, Paperclip, Send, SmilePlus, X } from "lucide-react";
import { UserName } from "../../components/User";
import { MessageEditor, type MessageEditorHandle } from "../../components/MessageEditor";
import { EmojiPicker } from "../../components/EmojiPicker";
import { dedupeEmojis, type Emoji } from "../../helpers/emoji";
import type { ConcordChannelDraft, ConcordCommunity, Media } from "@applesauce/concord";
import { useChannelDraft } from "../../hooks/use-channel-draft";
import { sendErrorText, useWriteReadiness, writeReasonText, writeRefused } from "../../hooks/use-write-readiness";

export function ThreadComposer({
  community,
  channelId,
  draft,
  replyingTo,
  fullPage,
  favorites,
  onClear,
}: {
  community: ConcordCommunity;
  channelId: string;
  draft: ConcordChannelDraft;
  replyingTo: string | null;
  fullPage: boolean;
  favorites: Emoji[];
  onClear: () => void;
}) {
  const saved = useChannelDraft(draft);
  const text = saved.value.text;
  const files = saved.value.files ?? [];
  const setText = (value: string | ((previous: string) => string)) =>
    saved.update({ text: typeof value === "function" ? value(text) : value });
  // Thread replies wait on the channel's own reply dependencies (SDK writeReadiness$("reply")).
  const readiness = useWriteReadiness(community, channelId, "reply");
  const writable = readiness?.ready === true;
  const waitingText = readiness && !readiness.ready ? writeReasonText(readiness.reason) : "Connecting…";
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const [pickerOpen, setPickerOpen] = useState(false);
  const [upload, setUpload] = useState<Media.ConcordUploadProgress | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const editorRef = useRef<MessageEditorHandle>(null);
  useEffect(() => {
    if (fullPage && replyingTo && saved.ready) editorRef.current?.focus();
  }, [fullPage, replyingTo, saved.ready]);

  async function send() {
    const value = text.trim();
    if ((!value && !files.length) || sending || !saved.ready || !writable) return;
    setSending(true);
    setError("");
    try {
      // Retried/restored drafts may reference emoji no longer in favorites.
      // Prefer current definitions when the same shortcode is still available.
      saved.update({ emojis: dedupeEmojis([...favorites, ...(saved.value.emojis ?? [])]) });
      const attached = files.length > 0;
      await saved.send({ onUploadProgress: setUpload });
      if (replyingTo && (fullPage || attached)) onClear();
    } catch (err) {
      setError(sendErrorText(err) ?? String(err));
    } finally {
      setUpload(null);
      setSending(false);
    }
  }

  // Insert an emoji (unicode or `:shortcode:`) at the caret, preserving focus.
  function insertEmoji(emoji: string | Emoji) {
    const insert = typeof emoji === "string" ? emoji : `:${emoji.shortcode}:`;
    if (editorRef.current) editorRef.current.insertText(insert);
    else setText((t) => `${t}${insert}`);
  }

  if (writeRefused(readiness)) {
    return <p role="status" className={fullPage ? "px-4 py-4 text-base-content/70" : "shrink-0 px-4 pb-4 text-base-content/70"}>{writeReasonText(readiness.reason)}</p>;
  }

  return (
    <div className={fullPage ? "px-4 py-4" : "shrink-0 px-4 pb-4 max-sm:px-2"}>
      {(error || saved.error) && <p role="alert" className="text-error text-base">{error || saved.error}</p>}
      {replyingTo && (
        <div className="flex items-center justify-between gap-2 px-1 pb-1 text-base-content/60 text-base">
          <span className="flex items-center gap-1 min-w-0">
            <CornerDownRight size={12} className="shrink-0" />
            <span className="truncate">
              Replying to <UserName pubkey={replyingTo} community={community} />
            </span>
          </span>
          <button className={fullPage ? "btn btn-ghost text-base shrink-0" : "btn btn-ghost btn-xs btn-circle shrink-0"} title="Reply to the thread instead" onClick={onClear}>
            <X size={fullPage ? 18 : 14} /> {fullPage && "Cancel"}
          </button>
        </div>
      )}
      {files.length > 0 && (
        <ul aria-label="Attachments" className="mb-2 flex flex-wrap gap-2">
          {files.map((file, index) => (
            <li key={index} className="flex max-w-full items-center gap-1 bg-base-100 px-2">
              <span className="truncate">{file.name}</span>
              <button type="button" className="btn btn-ghost btn-square min-h-11 min-w-11"
                aria-label={`Remove ${file.name}`} disabled={sending}
                onClick={() => saved.update({ files: files.filter((_, i) => i !== index) })}>
                <X size={18} aria-hidden="true" />
              </button>
            </li>
          ))}
        </ul>
      )}
      {upload && upload.done < upload.total && (
        <p role="status" className="mb-2 text-base-content/70">
          {upload.phase === "encrypting" ? "Encrypting" : "Uploading"} attachment {upload.done + 1} of {upload.total}…
        </p>
      )}
      <div className={fullPage ? "flex flex-wrap items-center gap-2" : "flex items-end gap-2 bg-base-100 rounded-xl p-2"}>
        <input ref={fileInputRef} type="file" multiple hidden onChange={(event) => {
          saved.update({ files: [...files, ...Array.from(event.currentTarget.files ?? [])] });
          event.currentTarget.value = "";
        }} />
        <button type="button" className={fullPage ? "btn btn-ghost text-base" : "btn btn-ghost btn-sm btn-circle"}
          aria-label="Attach media" title="Attach media" disabled={!saved.ready || sending}
          onClick={() => fileInputRef.current?.click()}>
          <Paperclip size={18} aria-hidden="true" /> {fullPage && "Attach media"}
        </button>
        <span className="relative inline-flex shrink-0">
          <button className={fullPage ? "btn btn-ghost text-base" : "btn btn-ghost btn-sm btn-circle"} title="Emoji" disabled={!saved.ready} onClick={() => setPickerOpen((v) => !v)}>
            <SmilePlus size={18} /> {fullPage && "Emoji"}
          </button>
          {pickerOpen && (
            <EmojiPicker
              favorites={favorites}
              align="left"
              direction="up"
              onPick={(e) => insertEmoji(e)}
              onClose={() => setPickerOpen(false)}
            />
          )}
        </span>
        <MessageEditor
          ref={editorRef}
          community={community}
          value={text}
          onChange={setText}
          disabled={!saved.ready}
          submitOnEnter={!fullPage}
          onSubmit={() => void send()}
          ariaLabel="Reply"
          placeholder={!writable ? waitingText : replyingTo ? "Write a reply…" : "Reply in thread"}
          className={fullPage ? "textarea w-full min-h-24 bg-base-100 text-base" : "py-1.5 max-h-35 overflow-y-auto leading-snug text-base-content"}
          wrapperClassName={fullPage ? "order-first w-full" : "flex-1 self-center"}
        />
        <button
          className={fullPage ? "btn btn-primary text-base ml-auto" : "btn btn-primary btn-sm btn-circle shrink-0"}
          title={!writable ? waitingText : fullPage ? "Post reply" : "Send"}
          onClick={send}
          disabled={!saved.ready || sending || !writable || (!text.trim() && !files.length)}
        >
          {sending ? <Loader2 size={16} className="animate-spin" /> : <Send size={16} />}
          {fullPage && (sending ? "Posting…" : "Post reply")}
        </button>
      </div>
    </div>
  );
}
