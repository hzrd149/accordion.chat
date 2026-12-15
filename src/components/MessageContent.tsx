import { memo, useCallback, useMemo, useState } from "react";
import { getParsedContent } from "applesauce-content/text";
import type { Content } from "applesauce-content/nast";
import {
  decodeAddressPointer,
  decodeEventPointer,
  getProfileContent,
  getPubkeyFromDecodeResult,
  isAddressPointer,
  isEventPointer,
  type AddressPointer,
  type EventPointer,
} from "applesauce-core/helpers";
import { use$, useEventStore, useRenderedContent, type ComponentMap } from "applesauce-react/hooks";
import { kinds, type NostrEvent } from "nostr-tools";
import Lightbox from "yet-another-react-lightbox";
import { useAttachmentSources } from "../hooks/use-attachment-sources";
import { authorizedMediaSlides } from "../helpers/media-slides";
import type { ConcordCommunity } from "@applesauce/concord";
import type { MediaAttachment } from "@applesauce/concord/helpers";
import { shortNpub } from "../helpers/util";
import { UserAvatar, UserName } from "./User";
import { CHANNEL_MENTION } from "../helpers/channel-mentions";
import { ChannelMention } from "./ChannelMention";
import { useRoleMentions } from "../hooks/use-role-mentions";
import { splitRoleMentions, type MentionedRole } from "../helpers/role-mentions";
import { roleColor } from "../helpers/roles";
import type { Nodes as MdNodes, PhrasingContent, RootContent } from "mdast";
import { isAutolink, parseMarkdown, plainText, safeLinkHref, sourceOf } from "../helpers/markdown";
import { isBareInvite, planInviteCards, splitInvites, type InviteCardMode } from "../helpers/invite-cards";
import { InviteCard } from "./InviteCard";

/** A valid role mention, tinted with the role's colour (or the theme's primary when it has none). */
function RoleMention({ role }: { role: MentionedRole }) {
  const color = roleColor(role.color);
  return (
    <span
      className={`rounded px-0.5 font-medium ${color ? "" : "text-primary bg-primary/15"}`}
      style={color ? { color, backgroundColor: `${color}26` } : undefined}
    >
      @{role.name}
    </span>
  );
}

// Renders a chat message: applesauce-content parses the text into a NAST tree,
// and any link whose URL matches a NIP-92 attachment is rendered as decrypted
// inline media instead of a raw URL. Non-attachment links stay clickable.

/** A media attachment with a resolved URL (the only kind we render). */
type UrlAttachment = MediaAttachment & { url: string };
type ImageSlide = { src: string };

// Gallery tile: square, cover-fit media; a lone last tile (odd count) spans the
// full row and goes 16:9 via the last:odd variant (mirrors the old CSS rule).
const TILE =
  "relative block overflow-hidden rounded-lg aspect-square bg-base-200 cursor-zoom-in last:odd:col-span-2 last:odd:aspect-video";
const TILE_MEDIA = "w-full h-full object-cover block m-0";
const LINK_CLASS = "text-info hover:text-info/80 underline underline-offset-2";
const MAX_EMBED_DEPTH = 1;
/** Past about a screenful of text, a message folds behind "Read more". */
const LONG_CHARS = 1500;
const LONG_LINES = 20;
export function isLongMessage(text: string): boolean {
  if (text.length > LONG_CHARS) return true;
  let lines = 1;
  for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) if (++lines > LONG_LINES) return true;
  return false;
}

/** Blank lines between two blocks, as written, so each one shows as an empty line. */
function blankLines(prev: MdNodes | undefined, next: MdNodes): number {
  const end = prev?.position?.end.line;
  const start = next.position?.start.line;
  return end === undefined || start === undefined ? 0 : Math.max(0, start - end - 1);
}
const HEADING_SIZES = ["text-xl", "text-lg", "text-base"];

type NostrPointer = EventPointer | AddressPointer;

/** Images and videos tile into a gallery grid; audio/files always stand alone. */
function isGalleryMedia(att: UrlAttachment): boolean {
  const kind = att.type?.split("/")[0];
  return kind === "image" || kind === "video" || kind === undefined;
}

function isImageMedia(att: UrlAttachment): boolean {
  const kind = att.type?.split("/")[0];
  return kind === "image" || kind === undefined;
}

function AttachmentView({
  att,
  src,
  gallery,
  onImageOpen,
  unavailable,
}: {
  att: UrlAttachment;
  src: string | null;
  gallery?: boolean;
  onImageOpen?: (src: string) => void;
  unavailable?: string;
}) {
  const kind = att.type?.split("/")[0];
  const dimensions = att.dimensions?.match(/^([1-9]\d*)x([1-9]\d*)$/);
  const aspectRatio = dimensions && Number.isSafeInteger(Number(dimensions[1])) && Number.isSafeInteger(Number(dimensions[2]))
    ? `${dimensions[1]} / ${dimensions[2]}` : "16 / 9";
  // Keep the same frame while loading and after decoding, including legacy
  // attachments without dimensions. Media uses contain rather than cropping.
  const frame = gallery ? TILE : "relative block mt-1.5 w-full max-w-[400px] max-h-[340px] overflow-hidden rounded-lg bg-base-200";
  const frameStyle = gallery ? undefined : { aspectRatio };

  if (!src && unavailable) return (
    <div role="status" className="mt-1.5 rounded-lg bg-base-200 p-3 text-xs text-base-content/60">
      Attachment unavailable ({unavailable}).
      {unavailable === "download-failed" && " Check the media server connection."}
      {unavailable === "refused" && " Local or private server blocked."}
    </div>
  );
  if (!src)
    return (
      <div
        data-message-pending
        className={
          gallery
            ? `${TILE} animate-pulse`
            : kind === "audio"
              ? "block mt-1.5 rounded-lg w-full max-w-[320px] h-[40px] bg-base-200 animate-pulse"
              : `${frame} animate-pulse`
        }
        style={kind === "audio" ? undefined : frameStyle}
      />
    );
  if (kind === "video") {
    if (gallery)
      return (
        <div className={TILE}>
          <video className={TILE_MEDIA} src={src} controls playsInline />
        </div>
      );
    return (
      <div className={frame} style={frameStyle}>
        <video className="block w-full h-full object-contain" src={src} controls playsInline />
      </div>
    );
  }
  if (kind === "audio")
    return <audio className="block mt-1.5 rounded-lg w-full max-w-[320px] h-[40px]" src={src} controls />;
  if (kind === "image" || kind === undefined) {
    return (
      <button
        type="button"
        className={`${frame} appearance-none p-0 border-0`}
        style={frameStyle}
        aria-label="Open image"
        onClick={() => onImageOpen?.(src)}
      >
        <img
          className={
            gallery
              ? TILE_MEDIA
              : "block w-full h-full object-contain cursor-zoom-in"
          }
          src={src}
          alt=""
          loading="lazy"
        />
      </button>
    );
  }
  // Non-previewable file — offer a download.
  return (
    <a
      href={src}
      target="_blank"
      rel="noreferrer"
      download
      className="inline-block mt-1.5 rounded-lg px-3 py-2 bg-base-200 text-base-content no-underline"
    >
      📎 {att.type ?? "file"}
    </a>
  );
}

function tagValue(event: NostrEvent, name: string): string | undefined {
  return event.tags.find((tag) => tag[0] === name)?.[1];
}

function eventTitle(event: NostrEvent): string | undefined {
  if (event.kind === kinds.Metadata) return getProfileContent(event)?.display_name ?? getProfileContent(event)?.name;
  return tagValue(event, "title") ?? tagValue(event, "name") ?? tagValue(event, "summary") ?? tagValue(event, "alt");
}

function eventSummary(event: NostrEvent): string | undefined {
  return tagValue(event, "summary") ?? tagValue(event, "description") ?? tagValue(event, "alt");
}

function eventImage(event: NostrEvent): string | undefined {
  if (event.kind === kinds.Metadata) return getProfileContent(event)?.picture;
  return tagValue(event, "image") ?? tagValue(event, "thumb") ?? tagValue(event, "thumbnail");
}

function shortId(id: string): string {
  return `${id.slice(0, 8)}…${id.slice(-6)}`;
}

function formatTime(timestamp: number): string {
  if (!timestamp) return "Unknown time";
  return new Date(timestamp * 1000).toLocaleString();
}

function pointerFromMention(encoded: string): NostrPointer | null {
  const value = encoded.replace(/^nostr:/, "");
  return decodeEventPointer(value) ?? decodeAddressPointer(value);
}

function externalNostrUrl(encoded: string): string {
  return `https://njump.me/${encoded.replace(/^nostr:/, "")}`;
}

const embeddedContentComponents: ComponentMap = {
  text: ({ node }) => <span>{node.value}</span>,
  link: ({ node }) => (
    <a href={node.href} target="_blank" rel="noreferrer" className={LINK_CLASS}>
      {node.value}
    </a>
  ),
  mention: ({ node }) => {
    const pubkey = getPubkeyFromDecodeResult(node.decoded);
    if (pubkey) {
      return (
        <span className="text-primary bg-primary/15 rounded px-0.5 font-medium">
          @<UserName pubkey={pubkey} />
        </span>
      );
    }
    return (
      <a href={externalNostrUrl(node.encoded)} target="_blank" rel="noreferrer" className={LINK_CLASS}>
        {node.encoded}
      </a>
    );
  },
  hashtag: ({ node }) => <span className="text-info">#{node.name}</span>,
  emoji: ({ node }) => <img className="h-[1.35em] w-auto align-middle object-contain" src={node.url} alt={node.raw} title={node.code} loading="lazy" />,
};

function EmbeddedEventContent({ event }: { event: NostrEvent }) {
  return <>{useRenderedContent(event, embeddedContentComponents, { maxLength: 360, cacheKey: null })}</>;
}

function EventMeta({ event, label }: { event: NostrEvent; label?: string }) {
  return (
    <div className="flex items-center gap-2 min-w-0 text-xs text-base-content/60">
      <UserAvatar pubkey={event.pubkey} className="w-5 h-5" />
      <span className="font-medium text-base-content truncate">
        <UserName pubkey={event.pubkey} />
      </span>
      <span className="shrink-0">·</span>
      <span className="shrink-0">{label ?? `kind ${event.kind}`}</span>
      <span className="shrink-0">·</span>
      <span className="truncate">{formatTime(event.created_at)}</span>
    </div>
  );
}

function ProfileEmbed({ event, encoded }: { event: NostrEvent; encoded: string }) {
  const profile = getProfileContent(event);
  const name = profile?.display_name || profile?.name || shortNpub(event.pubkey);
  return (
    <EmbedShell encoded={encoded}>
      <div className="flex items-start gap-3">
        <UserAvatar pubkey={event.pubkey} className="w-10 h-10" />
        <div className="min-w-0 flex-1">
          <div className="font-semibold truncate">{name}</div>
          <div className="text-xs text-base-content/60 font-mono truncate">{shortNpub(event.pubkey)}</div>
          {profile?.about && <div className="mt-1 text-sm line-clamp-3 whitespace-pre-wrap break-words">{profile.about}</div>}
        </div>
      </div>
    </EmbedShell>
  );
}

function TextEventEmbed({ event, encoded, label }: { event: NostrEvent; encoded: string; label?: string }) {
  return (
    <EmbedShell encoded={encoded}>
      <EventMeta event={event} label={label} />
      <div className="mt-2 text-sm whitespace-pre-wrap break-words">
        <EmbeddedEventContent event={event} />
      </div>
    </EmbedShell>
  );
}

function ArticleEmbed({ event, encoded }: { event: NostrEvent; encoded: string }) {
  const title = eventTitle(event) ?? "Long-form article";
  const summary = eventSummary(event);
  const image = eventImage(event);
  return (
    <EmbedShell encoded={encoded}>
      <EventMeta event={event} label="article" />
      <div className="mt-2 flex gap-3">
        {image && <img src={image} alt="" className="h-16 w-16 rounded object-cover bg-base-300 shrink-0" loading="lazy" />}
        <div className="min-w-0 flex-1">
          <div className="font-semibold line-clamp-2">{title}</div>
          {summary ? (
            <div className="mt-1 text-sm text-base-content/75 line-clamp-3 whitespace-pre-wrap break-words">{summary}</div>
          ) : (
            <div className="mt-1 text-sm text-base-content/75 line-clamp-3 whitespace-pre-wrap break-words">
              <EmbeddedEventContent event={event} />
            </div>
          )}
        </div>
      </div>
    </EmbedShell>
  );
}

function ShareEmbed({ event, encoded }: { event: NostrEvent; encoded: string }) {
  return (
    <EmbedShell encoded={encoded}>
      <EventMeta event={event} label={event.kind === kinds.Repost ? "repost" : "share"} />
      <div className="mt-2 text-sm text-base-content/75 whitespace-pre-wrap break-words">
        {event.content ? <EmbeddedEventContent event={event} /> : "Shared another Nostr event."}
      </div>
      <ReferencedTags event={event} />
    </EmbedShell>
  );
}

function ReactionEmbed({ event, encoded }: { event: NostrEvent; encoded: string }) {
  return (
    <EmbedShell encoded={encoded}>
      <EventMeta event={event} label="reaction" />
      <div className="mt-2 text-sm">
        Reacted with <span className="font-semibold">{event.content || "+"}</span>
      </div>
      <ReferencedTags event={event} />
    </EmbedShell>
  );
}

function LiveEventEmbed({ event, encoded }: { event: NostrEvent; encoded: string }) {
  const title = eventTitle(event) ?? "Live event";
  const summary = eventSummary(event);
  const image = eventImage(event);
  const status = tagValue(event, "status");
  return (
    <EmbedShell encoded={encoded}>
      <EventMeta event={event} label="live" />
      <div className="mt-2 flex gap-3">
        {image && <img src={image} alt="" className="h-16 w-16 rounded object-cover bg-base-300 shrink-0" loading="lazy" />}
        <div className="min-w-0 flex-1">
          <div className="font-semibold line-clamp-2">{title}</div>
          {status && <div className="mt-1 badge badge-sm badge-primary">{status}</div>}
          {summary && <div className="mt-1 text-sm text-base-content/75 line-clamp-3 whitespace-pre-wrap break-words">{summary}</div>}
        </div>
      </div>
    </EmbedShell>
  );
}

function ReferencedTags({ event }: { event: NostrEvent }) {
  const refs = event.tags.filter((tag) => (tag[0] === "e" || tag[0] === "a") && tag[1]).slice(0, 2);
  if (!refs.length) return null;
  return (
    <div className="mt-2 flex flex-wrap gap-1.5 text-xs text-base-content/60">
      {refs.map((tag, i) => (
        <span key={`${tag[0]}-${tag[1]}-${i}`} className="rounded bg-base-300 px-1.5 py-0.5 font-mono">
          {tag[0]}:{tag[1].length > 28 ? `${tag[1].slice(0, 18)}…${tag[1].slice(-8)}` : tag[1]}
        </span>
      ))}
    </div>
  );
}

function GenericEventEmbed({ event, encoded }: { event: NostrEvent; encoded: string }) {
  const title = eventTitle(event);
  const summary = eventSummary(event);
  const content = event.content.trim();
  return (
    <EmbedShell encoded={encoded}>
      <EventMeta event={event} />
      {title && <div className="mt-2 font-semibold line-clamp-2">{title}</div>}
      {(summary || content) && (
        <div className="mt-1 text-sm text-base-content/75 line-clamp-4 whitespace-pre-wrap break-words">
          {summary ?? content}
        </div>
      )}
      <div className="mt-2 text-xs text-base-content/50 font-mono">{shortId(event.id)}</div>
      <ReferencedTags event={event} />
    </EmbedShell>
  );
}

function EmbedShell({ encoded, children }: { encoded: string; children: React.ReactNode }) {
  return (
    <div className="mt-2 max-w-[min(520px,100%)] rounded-xl border border-base-300 bg-base-200/70 px-3 py-2.5 text-base-content">
      {children}
      <a href={externalNostrUrl(encoded)} target="_blank" rel="noreferrer" className={`mt-2 inline-block text-xs ${LINK_CLASS}`}>
        Open on Nostr ↗
      </a>
    </div>
  );
}

function LoadedEventEmbed({ event, encoded }: { event: NostrEvent; encoded: string }) {
  if (event.kind === kinds.Metadata) return <ProfileEmbed event={event} encoded={encoded} />;
  if (event.kind === kinds.ShortTextNote) return <TextEventEmbed event={event} encoded={encoded} label="note" />;
  if (event.kind === 1111) return <TextEventEmbed event={event} encoded={encoded} label="comment" />;
  if (event.kind === kinds.Repost || event.kind === kinds.GenericRepost) return <ShareEmbed event={event} encoded={encoded} />;
  if (event.kind === kinds.Reaction) return <ReactionEmbed event={event} encoded={encoded} />;
  if (event.kind === kinds.LongFormArticle) return <ArticleEmbed event={event} encoded={encoded} />;
  if (event.kind === kinds.LiveEvent) return <LiveEventEmbed event={event} encoded={encoded} />;
  return <GenericEventEmbed event={event} encoded={encoded} />;
}

function NostrEventEmbed({ pointer, encoded, depth = 0 }: { pointer: NostrPointer; encoded: string; depth?: number }) {
  const store = useEventStore();
  const event = use$(
    () => {
      if (depth > MAX_EMBED_DEPTH) return undefined;
      if (isEventPointer(pointer) || isAddressPointer(pointer)) return store.event(pointer);
      return undefined;
    },
    [store, pointer, depth],
  );

  if (depth > MAX_EMBED_DEPTH) {
    return (
      <a href={externalNostrUrl(encoded)} target="_blank" rel="noreferrer" className={LINK_CLASS}>
        {encoded}
      </a>
    );
  }
  if (!event) {
    return (
      <EmbedShell encoded={encoded}>
        <div data-message-pending className="flex items-center gap-2 text-sm text-base-content/60">
          <span className="loading loading-spinner loading-xs" />
          <span>Loading Nostr event…</span>
        </div>
      </EmbedShell>
    );
  }
  return <LoadedEventEmbed event={event} encoded={encoded} />;
}

export const MessageContent = memo(function MessageContent({
  text,
  attachments,
  emojiTags,
  community,
  channelId,
  mentionSource,
  collapse = true,
  embeds = true,
}: {
  text: string;
  attachments: MediaAttachment[];
  emojiTags?: string[][];
  community?: ConcordCommunity;
  channelId?: string;
  /** The original rumor, whose `role` tags and author decide which `@Role` mentions count. */
  mentionSource?: { pubkey: string; tags: string[][] };
  /** Fold a long message behind "Read more" (off where the message is the page, e.g. a forum post). */
  collapse?: boolean;
  /** Render invite links as community cards (off inside buttons and clamped previews). */
  embeds?: boolean;
}) {
  const long = collapse && isLongMessage(text);
  const [expanded, setExpanded] = useState(false);
  const folded = long && !expanded;
  const roles = useRoleMentions(community, mentionSource, text);
  type Node = Content | { type: "channelMention"; id: string } | { type: "roleMention"; role: MentionedRole };
  // Inline parse of one run of plain text: channel and role mentions, then applesauce's
  // NIP-19 mentions, links and NIP-30 `:shortcode:` emoji (resolved against the message's
  // emoji tags through a minimal event template).
  const parseInline = useCallback((value: string): Node[] => {
    const children: Node[] = [];
    const parse = (content: string) => splitRoleMentions(content, roles).flatMap((part): Node[] => typeof part === "string"
      ? getParsedContent({ kind: 9, content: part, tags: emojiTags ?? [], created_at: 0 }).children
      : [{ type: "roleMention", role: part }]);
    let last = 0;
    if (community) for (const match of value.matchAll(CHANNEL_MENTION)) {
      children.push(...parse(value.slice(last, match.index)), { type: "channelMention", id: match[1] });
      last = match.index + match[0].length;
    }
    children.push(...parse(value.slice(last)));
    return children;
  }, [emojiTags, community, roles]);
  const markdown = useMemo(() => parseMarkdown(text), [text]);
  const invitePlan = useMemo(() => embeds ? planInviteCards(text, markdown) : new Map<string, InviteCardMode>(), [embeds, text, markdown]);
  const withUrl = useMemo(
    () => attachments.filter((a): a is UrlAttachment => Boolean(a.url)),
    [attachments],
  );
  const sources = useAttachmentSources(community, channelId, attachments);
  const attachmentSrc = (attachment: MediaAttachment): string | null => {
    const value = sources.get(attachment);
    return value && "src" in value ? value.src : null;
  };
  const unavailable = (attachment: MediaAttachment): string | undefined => {
    if (!community || !channelId) return "retired";
    const value = sources.get(attachment);
    return value && "reason" in value ? value.reason : undefined;
  };
  const byUrl = useMemo(() => new Map(withUrl.map((a) => [a.url, a])), [withUrl]);
  const rendered = new Set<string>();
  /** Invite links whose card already replaced them in place. */
  const placedInvites = new Set<string>();
  /** Planned invite links first met where no card may go (link labels, emphasis). */
  const deferredInvites = new Set<string>();
  const [lightbox, setLightbox] = useState<{ slides: ImageSlide[]; index: number } | null>(null);
  // A decoded lightbox image must not outlive the same access boundary as its
  // inline tile. Revoking a blob URL alone does not clear an already decoded img.
  const lightboxSlides = authorizedMediaSlides(lightbox?.slides,
    [...sources.values()].flatMap((value) => "src" in value ? [value.src] : []));

  let key = 0;
  const nextKey = () => `n${key++}`;

  // Inline content is a list of text nodes and media attachments; `layout` then
  // coalesces consecutive runs of image/video media into a gallery grid.
  // Plain text stays a string until `layout`, so a card can take the line break next to it.
  type Item = { media: UrlAttachment } | { node: React.ReactNode } | { text: string } | { invite: string } | { lineBreak: true };
  const media = (att: UrlAttachment): Item => {
    rendered.add(att.url);
    return { media: att };
  };
  // Inside a link label or emphasis/strong/delete a card would be wrapped by that element
  // (a card inside a foreign <a> would open its href): there an invite link is plain text.
  let cardless = 0;
  const withoutCards = <T,>(render: () => T): T => {
    cardless++;
    try { return render(); } finally { cardless--; }
  };
  // Invite links: one alone on its line becomes its card in place; any other stays as written
  // (a bare naddr#fragment as plain text, never a Nostr embed), and a planned card not placed
  // here follows the message.
  const inlineItems = (value: string): Item[] => splitInvites(value).flatMap((part): Item[] => {
    if (typeof part === "string") return parsedItems(part);
    if (cardless) {
      // Its card follows the message; a later copy of the link is not placed in its stead.
      if (invitePlan.has(part.link)) deferredInvites.add(part.link);
      return [{ text: part.link }];
    }
    if (invitePlan.get(part.link) === "block" && !placedInvites.has(part.link) && !deferredInvites.has(part.link)) {
      placedInvites.add(part.link);
      return [{ invite: part.link }];
    }
    return embeds && !isBareInvite(part.link) ? parsedItems(part.link) : [{ text: part.link }];
  });
  const parsedItems = (value: string): Item[] => parseInline(value).flatMap((node): Item[] => {
    const k = nextKey();
    if (node.type === "roleMention") return [{ node: <RoleMention key={k} role={node.role} /> }];
    if (node.type === "channelMention") return [{ node: <ChannelMention key={k} community={community} id={node.id} link /> }];
    if (node.type === "link") {
      const att = byUrl.get(node.href);
      return [att ? media(att) : {
        node: <a key={k} href={node.href} target="_blank" rel="noreferrer" className={LINK_CLASS}>{node.value}</a>,
      }];
    }
    if (node.type === "gallery") {
      return node.links.map((href, j): Item => {
        const att = byUrl.get(href);
        return att ? media(att) : {
          node: <a key={`${k}-${j}`} href={href} target="_blank" rel="noreferrer" className={LINK_CLASS}>{href}</a>,
        };
      });
    }
    if (node.type === "mention") {
      // NIP-19 mention. Profile pointers stay inline; event/address pointers
      // become linked event embeds with kind-specific previews.
      const pointer = pointerFromMention(node.encoded);
      if (pointer) return [{ node: <NostrEventEmbed key={k} pointer={pointer} encoded={node.encoded} /> }];
      const pubkey = getPubkeyFromDecodeResult(node.decoded);
      return [{
        node: pubkey ? (
          <span key={k} className="text-primary bg-primary/15 rounded px-0.5 font-medium">
            @<UserName pubkey={pubkey} community={community} />
          </span>
        ) : <span key={k}>{node.encoded}</span>,
      }];
    }
    if (node.type === "emoji") {
      // NIP-30 custom emoji — render the tagged image inline.
      const e = node as unknown as { url: string; code: string; raw: string };
      return [{ node: <img key={k} className="h-[1.35em] w-auto align-middle object-contain" src={e.url} alt={e.raw} title={e.code} loading="lazy" /> }];
    }
    // text / hashtag — render the raw written form.
    const written = "value" in node ? (node as { value?: string }).value : undefined;
    return written ? [{ text: written }] : [];
  });

  const attachmentView = (att: UrlAttachment) => (
    <AttachmentView
      key={nextKey()}
      att={att}
      src={attachmentSrc(att)}
      unavailable={unavailable(att)}
      onImageOpen={(src) => setLightbox({ slides: [{ src }], index: 0 })}
    />
  );
  const layout = (items: Item[]): React.ReactNode[] => {
    // A card stands in for its whole line, including the `<…>` around a bare link:
    // drop the line breaks (soft or hard) and brackets around it.
    const nextToCard = (i: number) => (i > 0 && "invite" in items[i - 1]) || (i + 1 < items.length && "invite" in items[i + 1]);
    items = items.flatMap((it, i): Item[] => {
      if ("lineBreak" in it) return nextToCard(i) ? [] : [it];
      if (!("text" in it)) return [it];
      let value = it.text;
      if (i > 0 && "invite" in items[i - 1]) value = value.replace(/^[ \t]*>?[ \t]*\n?/, "");
      if (i + 1 < items.length && "invite" in items[i + 1]) value = value.replace(/\n?[ \t]*<?[ \t]*$/, "");
      return [{ text: value }];
    });
    const out: React.ReactNode[] = [];
    let run: UrlAttachment[] = [];
    const flushRun = () => {
      if (run.length === 0) return;
      if (run.length === 1) {
        out.push(attachmentView(run[0]));
      } else {
        const group = run;
        const imageSlides = () => group.filter(isImageMedia).map(attachmentSrc).filter((src): src is string => Boolean(src));
        out.push(
          <div className="grid grid-cols-2 gap-1 mt-1.5 max-w-[min(420px,100%)]" data-count={Math.min(group.length, 4)} key={nextKey()}>
            {group.map((att, j) => (
              <AttachmentView
                key={j}
                att={att}
                src={attachmentSrc(att)}
                unavailable={unavailable(att)}
                gallery
                onImageOpen={(openedSrc) => {
                  const slides = imageSlides().map((src) => ({ src }));
                  const index = Math.max(0, slides.findIndex((slide) => slide.src === openedSrc));
                  setLightbox({ slides, index });
                }}
              />
            ))}
          </div>,
        );
      }
      run = [];
    };
    for (const it of items) {
      if ("media" in it && isGalleryMedia(it.media)) {
        run.push(it.media);
      } else {
        flushRun();
        if ("media" in it) out.push(attachmentView(it.media));
        else if ("invite" in it) out.push(<InviteCard key={nextKey()} link={it.invite} />);
        else if ("text" in it) { if (it.text) out.push(<span key={nextKey()}>{it.text}</span>); }
        else if ("lineBreak" in it) out.push(<br key={nextKey()} />);
        else out.push(it.node);
      }
    }
    flushRun();
    return out;
  };

  // Markdown: formatting wraps inline items; anything unsafe or unsupported is shown as written.
  const literal = (node: MdNodes): Item[] => inlineItems(sourceOf(text, node));
  const wrapped = (Tag: "em" | "strong" | "del", children: PhrasingContent[]): Item[] =>
    [{ node: <Tag key={nextKey()}>{layout(withoutCards(() => children.flatMap(phrasing)))}</Tag> }];
  function phrasing(node: PhrasingContent): Item[] {
    switch (node.type) {
      case "text": return inlineItems(node.value);
      case "break": return [{ lineBreak: true }];
      case "emphasis": return wrapped("em", node.children);
      case "strong": return wrapped("strong", node.children);
      case "delete": return wrapped("del", node.children);
      case "inlineCode":
        return [{ node: <code key={nextKey()} className="rounded bg-base-300 px-1 font-mono text-[0.9em]">{node.value}</code> }];
      case "link": {
        const att = byUrl.get(node.url);
        if (att) return [media(att)];
        if (isAutolink(node)) return inlineItems(plainText(node));
        const href = safeLinkHref(node.url, plainText(node));
        return href ? [{
          node: <a key={nextKey()} href={href} title={href} target="_blank" rel="noreferrer" className={LINK_CLASS}>
            {layout(withoutCards(() => node.children.flatMap(phrasing)))}
          </a>,
        }] : literal(node);
      }
      case "image": {
        // Remote images are not loaded (that would leak readers' addresses); show a link.
        const att = byUrl.get(node.url);
        if (att) return [media(att)];
        const href = safeLinkHref(node.url, node.alt ?? "");
        return href ? [{
          node: <a key={nextKey()} href={href} title={href} target="_blank" rel="noreferrer" className={LINK_CLASS}>{node.alt || href}</a>,
        }] : literal(node);
      }
      case "html": return inlineItems(node.value);
      default: return literal(node);
    }
  }
  // GFM leaves trailing `_` out of an autolink, but an invite token may end in `_`:
  // rejoin them so the whole link reaches `inlineItems` as text.
  const rejoinInvites = (children: PhrasingContent[]): PhrasingContent[] => {
    if (invitePlan.size === 0) return children;
    const out: PhrasingContent[] = [];
    for (let i = 0; i < children.length; i++) {
      const node = children[i];
      const next = children[i + 1];
      const tail = next?.type === "text" ? /^_+/.exec(next.value)?.[0] : undefined;
      if (node.type === "link" && tail && isAutolink(node) && invitePlan.has(node.url + tail)) {
        out.push({ type: "text", value: node.url + (next as { value: string }).value });
        i++;
      } else out.push(node);
    }
    return out;
  };
  const inlineOf = (children: PhrasingContent[]) => layout(rejoinInvites(children).flatMap(phrasing));
  /** Sibling blocks, each separated by the blank lines written before it. */
  const blocks = (nodes: RootContent[], tight = false) => nodes.map((node, i) => {
    const gap = i === 0 ? 0 : blankLines(nodes[i - 1], node);
    return block(node, tight, gap ? { marginTop: `${gap}lh` } : undefined);
  });
  function block(node: RootContent, tight = false, style?: React.CSSProperties): React.ReactNode {
    const k = nextKey();
    switch (node.type) {
      case "paragraph":
        return tight ? <span key={k} style={style}>{inlineOf(node.children)}</span> : <div key={k} style={style}>{inlineOf(node.children)}</div>;
      case "heading":
        return <div key={k} role="heading" aria-level={node.depth} style={style} className={`font-bold ${HEADING_SIZES[node.depth - 1] ?? ""}`}>{inlineOf(node.children)}</div>;
      case "blockquote":
        return <blockquote key={k} style={style} className={`border-l-4 border-base-300 pl-3 text-base-content/80`}>{blocks(node.children)}</blockquote>;
      case "list": {
        const items = node.children.map((item, i) => {
          const gap = i === 0 ? 0 : blankLines(node.children[i - 1], item);
          return (
            <li key={nextKey()} style={gap ? { marginTop: `${gap}lh` } : undefined}>
              {item.checked != null && <input type="checkbox" className="checkbox checkbox-xs mr-1.5 align-middle" checked={item.checked} readOnly disabled />}
              {blocks(item.children, !node.spread && !item.spread)}
            </li>
          );
        });
        return node.ordered
          ? <ol key={k} start={node.start ?? undefined} style={style} className={`list-decimal pl-6`}>{items}</ol>
          : <ul key={k} style={style} className={`list-disc pl-6`}>{items}</ul>;
      }
      case "code":
        return <pre key={k} style={style} className={`overflow-x-auto rounded bg-base-200 p-2 font-mono text-sm whitespace-pre`}><code>{node.value}</code></pre>;
      case "thematicBreak":
        return <hr key={k} style={style} className={`border-base-300`} />;
      case "table":
        return (
          <div key={k} style={style} className={`overflow-x-auto`}>
            <table className="table table-sm w-auto">
              <tbody>
                {node.children.map((row, r) => (
                  <tr key={r}>
                    {row.children.map((cell, c) => {
                      const Cell = r === 0 ? "th" : "td";
                      return <Cell key={c} style={{ textAlign: node.align?.[c] ?? undefined }}>{inlineOf(cell.children)}</Cell>;
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      case "html":
        return <div key={k} style={style}>{layout(inlineItems(node.value))}</div>;
      default:
        return <div key={k} style={style}>{layout(literal(node))}</div>;
    }
  }

  const out: React.ReactNode[] = blocks(markdown.children);
  // Cards for invite links in running text (or not placed in their line) follow the message.
  for (const link of invitePlan.keys()) if (!placedInvites.has(link)) out.push(<InviteCard key={nextKey()} link={link} />);
  // Attachments whose URL never appeared in the text (e.g. other clients) get
  // appended so they're never silently dropped.
  out.push(...layout(withUrl.filter((a) => !rendered.has(a.url)).map((att) => ({ media: att }))));

  return (
    <>
      <div
        className={`whitespace-pre-wrap break-words text-base-content ${folded ? "max-h-80 overflow-hidden [mask-image:linear-gradient(to_bottom,black_70%,transparent)]" : ""}`}
        data-folded={folded || undefined}
      >
        {out}
      </div>
      {long && (
        <button type="button" className="btn btn-ghost mt-1 px-2 text-primary" aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}>
          {expanded ? "Show less" : "Read more"}
        </button>
      )}
      {attachments.some((attachment) => !attachment.url) && (
        <div role="status" className="mt-1.5 text-xs text-base-content/60">Attachment unavailable (invalid-descriptor).</div>
      )}
      <Lightbox
        open={lightboxSlides.length > 0}
        close={() => setLightbox(null)}
        index={Math.min(lightbox?.index ?? 0, Math.max(0, lightboxSlides.length - 1))}
        slides={lightboxSlides}
        controller={{ closeOnBackdropClick: true }}
      />
    </>
  );
});
