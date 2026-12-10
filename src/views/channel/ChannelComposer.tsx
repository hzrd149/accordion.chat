import { memo, useEffect, useMemo, useRef, useState } from "react";
import { use$ } from "applesauce-react/hooks";
import { Loader2, Paperclip, SmilePlus, X } from "lucide-react";
import { UserName } from "../../components/User";
import { MessageEditor, type MessageEditorHandle, type OfferedRole } from "../../components/MessageEditor";
import { EmojiPicker } from "../../components/EmojiPicker";
import type { Emoji } from "../../helpers/emoji";
import type { ConcordCommunity, ConcordChannelDraft, Media } from "@applesauce/concord";
import { useChannelDraft } from "../../hooks/use-channel-draft";
import { sendErrorText, useWriteReadiness, writeReasonText, writeRefused } from "../../hooks/use-write-readiness";
import { MissingChannelKeyError, PERM } from "@applesauce/concord";
import type { ReplyTarget } from "./types";

// The message composer. Owns its draft state locally so keystrokes re-render only
// this component, not the message list above it.
export const ChannelComposer = memo(function ChannelComposer({
  channelId,
  draft,
  channelName,
  channelPrivate,
  onClosePost,
  favorites,
  community,
  replyTo,
  onClearReply,
}: {
  channelId: string;
  draft: ConcordChannelDraft;
  channelName: string | undefined;
  channelPrivate: boolean;
  onClosePost?: () => void;
  favorites: Emoji[];
  community: ConcordCommunity;
  replyTo: ReplyTarget | null;
  onClearReply: () => void;
}) {
  const saved = useChannelDraft(draft);
  // Offer the Roles whose mention notifies (CORD-04 §8): mentionable ones, or all with Mention everyone.
  const liveRoles = use$(community.roles$);
  const mentionAny = use$(() => community.can$(PERM.MENTION_EVERYONE), [community]) ?? false;
  const offeredRoles = useMemo<OfferedRole[]>(() => (liveRoles ?? [])
    .filter((r) => !r.deleted && r.name && (mentionAny || (r.rank !== undefined && r.mentionable === true)))
    .map((r) => ({ id: r.role_id, name: r.name, ...(r.color ? { color: r.color } : {}) })), [liveRoles, mentionAny]);
  const text = saved.value.text;
  const files = saved.value.files ?? [];
  const isPost = Boolean(onClosePost);
  const activeReply = isPost ? undefined : replyTo ?? saved.value.replyTo;
  const missingTitle = isPost && !saved.value.subject?.trim();
  // The channel's own write dependencies (SDK writeReadiness$), not community-wide sync.
  // Typing and drafts stay available while it isn't ready; only sending waits.
  const readiness = useWriteReadiness(community, channelId, "send");
  const writable = readiness?.ready === true;
  const waitingText = readiness && !readiness.ready ? writeReasonText(readiness.reason) : "Connecting…";
  const titleRef = useRef<HTMLInputElement>(null);
  const { ready: draftReady, update: updateDraft } = saved;
  useEffect(() => {
    if (draftReady && replyTo && !isPost) updateDraft({ replyTo });
  }, [draftReady, isPost, replyTo, updateDraft]);
  useEffect(() => {
    if (isPost && draftReady) titleRef.current?.focus();
  }, [draftReady, isPost]);
  function setText(value: string | ((previous: string) => string), roles?: string[]) {
    saved.update({ text: typeof value === "function" ? value(text) : value, emojis: favorites,
      replyTo: activeReply, ...(roles && { roles: roles.length ? roles : undefined }) });
  }
  function setFiles(value: File[] | ((previous: readonly File[]) => File[])) {
    saved.update({ files: typeof value === "function" ? value(files) : value });
  }
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState("");
  const [upload, setUpload] = useState<Media.ConcordUploadProgress | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const editorRef = useRef<MessageEditorHandle>(null);

  // What this send is busy with, so a slow encrypt or Blossom upload reads as
  // progress rather than a dead Send button. Once every file is up, the publish
  // itself is all that's left.
  const status = !sending
    ? null
    : upload && upload.done < upload.total
      ? `${upload.phase === "encrypting" ? "Encrypting" : "Uploading"} file ${upload.done + 1} of ${upload.total}…`
      : "Sending…";

  // Insert an emoji (unicode or `:shortcode:`) at the caret, preserving focus.
  function insertEmoji(emoji: string | Emoji) {
    const insert = typeof emoji === "string" ? emoji : `:${emoji.shortcode}:`;
    if (editorRef.current) editorRef.current.insertText(insert);
    else setText((t) => `${t}${insert}`);
  }

  async function send() {
    const value = text.trim();
    if (sending || !saved.ready || missingTitle || !writable) return;
    if (!value && files.length === 0) return;
    setSending(true);
    setUpload(null);
    setSendError("");
    try {
      saved.update({ replyTo: activeReply, emojis: favorites });
      await saved.send({
        onUploadProgress: setUpload,
        ...(!isPost && { subject: undefined }),
      });
      onClearReply();
      onClosePost?.();
    } catch (err) {
      console.error("send failed", err);
      // A key can be rotated out from under an open composer, so name that case
      // rather than reporting it as a generic failure.
      setSendError(
        sendErrorText(err) ?? (err instanceof MissingChannelKeyError
          ? "You no longer hold this channel's key, so your message can't be encrypted."
          : `Couldn't send: ${(err as Error).message}`),
      );
      // The SDK retains a failed draft and edits made while uploading.
    } finally {
      setUpload(null);
      setSending(false);
    }
  }

  const tools = (
    <>
    <input
      ref={fileInputRef}
      type="file"
      multiple
      hidden
      onChange={(e) => {
        setFiles((prev) => [...prev, ...Array.from(e.target.files ?? [])]);
        e.target.value = "";
      }}
    />
    <button type="button" className={isPost ? "btn btn-ghost min-h-11" : "btn btn-ghost btn-sm btn-circle"} title="Attach files" disabled={!saved.ready || (isPost && sending)} onClick={() => fileInputRef.current?.click()}>
      <Paperclip size={20} /> {isPost && "Attach files"}
    </button>
    <span className="relative inline-flex">
      <button type="button" className={isPost ? "btn btn-ghost min-h-11" : "btn btn-ghost btn-sm btn-circle"} title="Emoji" disabled={!saved.ready || (isPost && sending)} onClick={() => setPickerOpen((v) => !v)}>
        <SmilePlus size={20} /> {isPost && "Emoji"}
      </button>
      {pickerOpen && (
        <EmojiPicker
          favorites={favorites}
          align={isPost ? "left" : "right"}
          direction="up"
          onPick={(e) => insertEmoji(e)}
          onClose={() => setPickerOpen(false)}
        />
      )}
    </span>
    </>
  );

  if (writeRefused(readiness)) {
    return (
      <div role="status" className="shrink-0 border-t border-base-300 px-4 py-3 text-base-content/70">
        {writeReasonText(readiness.reason)}
      </div>
    );
  }

  return (
    <form
      className={isPost ? "flex-1 min-h-0 overflow-y-auto space-y-4 p-4 sm:p-6" : "px-4 pb-5 safe-bottombar shrink-0 max-sm:px-2"}
      aria-label={isPost ? "New post" : "Send message"}
      onSubmit={(event) => {
        event.preventDefault();
        void send();
      }}
    >
      {isPost && <h2 className="text-2xl font-semibold">New post</h2>}
      {saved.error && <div role="alert" className="text-error">{saved.error}</div>}
      {isPost && (
        <label className="block space-y-2 font-medium">
          <span>Title</span>
          <input ref={titleRef} className="input w-full min-h-11 text-base"
            required disabled={!saved.ready || sending}
            value={saved.value.subject ?? ""}
            onChange={(event) => saved.update({ subject: event.target.value })} />
        </label>
      )}
      {sendError && (
        <div className="flex justify-between items-center gap-2 bg-error/10 text-error rounded-t-lg px-4 py-1.5 text-[13px] -mb-1 max-sm:px-2">
          <span>{sendError}</span>
          <button type="button" className="btn btn-ghost btn-xs btn-circle" onClick={() => setSendError("")}>
            <X size={14} />
          </button>
        </div>
      )}
      {activeReply && (
        <div className="flex justify-between bg-base-200 rounded-t-lg px-4 py-1.5 text-[13px] text-base-content/60 -mb-1 max-sm:px-2">
          <span>
            Replying to <UserName pubkey={activeReply.author} community={community} />
          </span>
          <button type="button" className="btn btn-ghost btn-sm btn-circle" onClick={() => {
            saved.update({ replyTo: undefined });
            onClearReply();
          }}>
            <X size={16} />
          </button>
        </div>
      )}
      {files.length > 0 && (
        <div className="flex flex-wrap gap-1.5 px-1 py-2">
          {files.map((f, i) => (
            <span
              className="inline-flex items-center gap-1.5 bg-base-200 rounded-md px-2 py-1 text-[13px] text-base-content max-w-[220px] overflow-hidden whitespace-nowrap text-ellipsis"
              key={i}
              title={f.name}
            >
              📎 {f.name}
              <button type="button" className={isPost ? "btn btn-ghost min-h-11 min-w-11" : "text-base-content/60 hover:text-error inline-flex"}
                aria-label={`Remove ${f.name}`} disabled={isPost && sending}
                onClick={() => setFiles((prev) => prev.filter((_, j) => j !== i))}>
                <X size={12} />
              </button>
            </span>
          ))}
        </div>
      )}
      {status && (
        <div className="flex items-center gap-2 px-1 py-2 text-[13px] text-base-content/60" role="status" aria-live="polite">
          <span className="loading loading-spinner loading-xs" />
          {status}
        </div>
      )}
      {isPost && <div className="block font-medium">Body</div>}
      <div className={isPost
        ? "relative flex flex-wrap items-center gap-2 rounded-box border border-base-300 p-2"
        : "relative flex items-center gap-1 bg-base-200 rounded-lg px-4 max-sm:px-2"}>
        {!isPost && tools}
        <MessageEditor
          ref={editorRef}
          community={community}
          value={text}
          onChange={setText}
          roles={offeredRoles}
          roleIds={saved.value.roles}
          disabled={!saved.ready || (isPost && sending)}
          submitOnEnter={!isPost}
          onSubmit={() => void send()}
          ariaLabel={isPost ? "Body" : "Message"}
          placeholder={isPost ? undefined : writable ? `Message ${channelPrivate ? "🔒" : "#"}${channelName ?? ""}` : waitingText}
          className={isPost ? "textarea w-full min-h-48 text-base" : "py-3 max-h-50 overflow-y-auto leading-snug text-base-content"}
          wrapperClassName={isPost ? "w-full" : "flex-1"}
        />
        {isPost && tools}
        {!isPost && <button type="submit"
          className="btn btn-primary btn-sm max-[380px]:btn-square"
          disabled={sending || !writable || missingTitle || (!text.trim() && files.length === 0)}
          title={writable ? undefined : waitingText}
        >
          {sending ? (
            // The line above the input carries the phase; keep the label steady so
            // the button doesn't resize on every step.
            <>
              <Loader2 size={14} className="animate-spin" />
              <span className="max-[380px]:hidden">Sending…</span>
            </>
          ) : (
            <>
              <span className="max-[380px]:hidden">Send</span>
              <span className="hidden max-[380px]:inline">Go</span>
            </>
          )}
        </button>}
      </div>
      {isPost && (
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" className="btn btn-ghost min-h-11 text-base" disabled={sending} onClick={onClosePost}>
            Cancel
          </button>
          <button type="submit" className="btn btn-primary min-h-11 text-base"
            disabled={!saved.ready || sending || !writable || missingTitle || (!text.trim() && files.length === 0)}
            title={writable ? undefined : waitingText}>
            {sending ? "Publishing…" : "Publish post"}
          </button>
        </div>
      )}
    </form>
  );
});
