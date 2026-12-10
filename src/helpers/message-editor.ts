// The message composer's TipTap document model, without React. Drafts and sent
// messages stay plain text with `nostr:npub…` mentions (the chat rumor builder
// turns those into `p` tags); the editor shows each one as an atomic mention
// node and serializes it back to the same text.

import { Editor, mergeAttributes, Node, nodePasteRule, type Extensions, type JSONContent } from "@tiptap/core";
import Document from "@tiptap/extension-document";
import HardBreak from "@tiptap/extension-hard-break";
import Paragraph from "@tiptap/extension-paragraph";
import Text from "@tiptap/extension-text";
import { UndoRedo } from "@tiptap/extensions";
import { nip19 } from "nostr-tools";
import type { ConcordCommunity } from "@applesauce/concord";
import { detectMention } from "../hooks/mentions";
import { CHANNEL_MENTION, channelMentionText } from "./channel-mentions";

export interface MentionAttrs {
  pubkey: string;
  bech32: string;
}

export interface MentionOptions {
  /** Whose nicknames mention chips show. */
  community?: ConcordCommunity;
}

/** A `nostr:` profile link in stored text; only these become mention nodes on load. */
const STORED_MENTION = /(?<![\w./:?=])nostr:(np(?:ub|rofile)1[0-9a-z]+)/g;
/** Pasted profile links, with or without the `nostr:` scheme. */
const PASTED_MENTION = /(?<![\w./:?=])(?:nostr:)?(np(?:ub|rofile)1[0-9a-z]+)/g;

export function mentionAttrs(bech32: string): MentionAttrs | undefined {
  try {
    const decoded = nip19.decode(bech32);
    if (decoded.type === "npub") return { pubkey: decoded.data, bech32 };
    if (decoded.type === "nprofile") return { pubkey: decoded.data.pubkey, bech32 };
  } catch {
    // not a profile pointer
  }
}

/** An inline, atomic profile mention that serializes as `nostr:<bech32>`. */
export const MentionNode = Node.create<MentionOptions>({
  name: "nprofile",
  group: "inline",
  inline: true,
  atom: true,
  selectable: false,

  addOptions() {
    return { community: undefined };
  },

  addAttributes() {
    return {
      pubkey: { default: null, parseHTML: (el) => el.getAttribute("data-pubkey"), renderHTML: (a) => ({ "data-pubkey": a.pubkey }) },
      bech32: { default: null, parseHTML: (el) => el.getAttribute("data-bech32"), renderHTML: (a) => ({ "data-bech32": a.bech32 }) },
    };
  },

  parseHTML() {
    return [{ tag: `span[data-type="${this.name}"]` }];
  },

  renderHTML({ HTMLAttributes }) {
    return ["span", mergeAttributes(HTMLAttributes, { "data-type": this.name }), "@"];
  },

  renderText({ node }) {
    return `nostr:${node.attrs.bech32}`;
  },

  addPasteRules() {
    return [
      nodePasteRule({
        type: this.type,
        getAttributes: (match) => match.data,
        find: (text) => {
          const found = [];
          for (const match of text.matchAll(PASTED_MENTION)) {
            const attrs = mentionAttrs(match[1]);
            if (attrs) found.push({ index: match.index, text: match[0], data: attrs });
          }
          return found;
        },
      }),
    ];
  },
});

export const ChannelMentionNode = Node.create<MentionOptions>({
  name: "channelMention",
  group: "inline",
  inline: true,
  atom: true,
  selectable: false,
  addOptions: () => ({ community: undefined }),
  addAttributes: () => ({
    id: { default: null, parseHTML: (el) => el.getAttribute("data-channel-id"), renderHTML: (a) => ({ "data-channel-id": a.id }) },
  }),
  parseHTML: () => [{ tag: 'span[data-type="channelMention"]' }],
  renderHTML: ({ HTMLAttributes }) => ["span", mergeAttributes(HTMLAttributes, { "data-type": "channelMention" }), "#"],
  renderText: ({ node }) => channelMentionText(node.attrs.id),
  addPasteRules() {
    return [nodePasteRule({ find: CHANNEL_MENTION, type: this.type, getAttributes: (match) => ({ id: match[1] }) })];
  },
});

/** A Role mention as stored: its id (kept in the draft's `roles`) and the name its text spells. */
export interface RoleMentionAttrs {
  id: string;
  name: string;
}

/**
 * An inline, atomic Role mention (CORD-03 §3) that serializes as `@Name`. The text alone
 * doesn't say which Role it is; the composer keeps the ids in the draft's `roles`.
 */
export const RoleMentionNode = Node.create<MentionOptions>({
  name: "roleMention",
  group: "inline",
  inline: true,
  atom: true,
  selectable: false,
  addOptions: () => ({ community: undefined }),
  addAttributes: () => ({
    id: { default: null, parseHTML: (el) => el.getAttribute("data-role-id"), renderHTML: (a) => ({ "data-role-id": a.id }) },
    name: { default: "", parseHTML: (el) => el.getAttribute("data-role-name"), renderHTML: (a) => ({ "data-role-name": a.name }) },
  }),
  parseHTML: () => [{ tag: 'span[data-type="roleMention"]' }],
  renderHTML: ({ node, HTMLAttributes }) => ["span", mergeAttributes(HTMLAttributes, { "data-type": "roleMention" }), `@${node.attrs.name}`],
  renderText: ({ node }) => `@${node.attrs.name}`,
});

/** The editor's schema: plain paragraphs, line breaks, undo and mentions. */
export function messageEditorExtensions(
  mention: Node<MentionOptions> = MentionNode,
  channel: Node<MentionOptions> = ChannelMentionNode,
  role: Node<MentionOptions> = RoleMentionNode,
): Extensions {
  return [Document, Paragraph, Text, HardBreak, UndoRedo, mention, channel, role];
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function roleMatches(line: string, roles: readonly RoleMentionAttrs[]) {
  const named = roles.filter((r) => r.name).sort((a, b) => b.name.length - a.name.length);
  if (!named.length) return [];
  const pattern = new RegExp(`@(${named.map((r) => escapeRegExp(r.name)).join("|")})`, "g");
  return Array.from(line.matchAll(pattern), (match) => ({
    match, type: "roleMention", attrs: named.find((r) => r.name === match[1]) as RoleMentionAttrs | undefined,
  }));
}

function lineContent(line: string, roles: readonly RoleMentionAttrs[]): JSONContent[] | undefined {
  const parts: JSONContent[] = [];
  let last = 0;
  const matches = [
    ...Array.from(line.matchAll(STORED_MENTION), (match) => ({ match, type: "nprofile", attrs: mentionAttrs(match[1]) as object | undefined })),
    ...Array.from(line.matchAll(CHANNEL_MENTION), (match) => ({ match, type: "channelMention", attrs: { id: match[1] } as object | undefined })),
    ...roleMatches(line, roles),
  ].sort((a, b) => a.match.index - b.match.index);
  for (const { match, type, attrs } of matches) {
    if (!attrs || match.index < last) continue;
    if (match.index > last) parts.push({ type: "text", text: line.slice(last, match.index) });
    parts.push({ type, attrs });
    last = match.index + match[0].length;
  }
  if (last < line.length) parts.push({ type: "text", text: line.slice(last) });
  return parts.length ? parts : undefined;
}

/**
 * Stored message text → editor document, one paragraph per line. `@Name` becomes a Role
 * chip only for `roles`, the ones the draft says it mentions.
 */
export function textToDoc(text: string, roles: readonly RoleMentionAttrs[] = []): JSONContent {
  return { type: "doc", content: text.split("\n").map((line) => ({ type: "paragraph", content: lineContent(line, roles) })) };
}

/** The Roles the document mentions, once each, in order. */
export function docRoleIds(editor: Editor): string[] {
  const ids: string[] = [];
  editor.state.doc.descendants((node) => {
    if (node.type.name === "roleMention" && node.attrs.id && !ids.includes(node.attrs.id)) ids.push(node.attrs.id);
  });
  return ids;
}

/** Replace an `@query` with a Role chip and a trailing space. */
export function insertRoleMention(editor: Editor, range: { from: number; to: number }, role: RoleMentionAttrs): boolean {
  if (!/^[0-9a-f]{64}$/.test(role.id) || !role.name) return false;
  return editor.chain().focus().insertContentAt(range, [
    { type: "roleMention", attrs: { id: role.id, name: role.name } },
    { type: "text", text: " " },
  ]).run();
}

/** Editor document → stored message text. */
export function docToText(editor: Editor): string {
  return editor.getText({ blockSeparator: "\n" });
}

export interface MentionQuery {
  kind?: "user" | "channel";
  query: string;
  /** Document range of the `@query` to replace. */
  from: number;
  to: number;
}

/** The `@query` the caret sits in, within its paragraph. */
export function findMentionQuery(editor: Editor): MentionQuery | null {
  const { $from, empty } = editor.state.selection;
  if (!empty) return null;
  // Leaf nodes (mentions, breaks) count as one character, matching their document size.
  const before = $from.parent.textBetween(0, $from.parentOffset, undefined, "￼");
  const channel = /(?:^|\s)#([^\s<>#]*)$/.exec(before);
  if (channel) return { kind: "channel", query: channel[1], from: $from.pos - channel[1].length - 1, to: $from.pos };
  const found = detectMention(before, before.length);
  if (!found) return null;
  return { query: found.query, from: $from.pos - (before.length - found.start), to: $from.pos };
}

export function insertChannelMention(editor: Editor, range: { from: number; to: number }, id: string): boolean {
  if (!/^[0-9a-f]{64}$/.test(id)) return false;
  return editor.chain().focus().insertContentAt(range, [
    { type: "channelMention", attrs: { id } },
    { type: "text", text: " " },
  ]).run();
}

/** Replace an `@query` with a mention of `pubkey` and a trailing space. */
export function insertMention(editor: Editor, range: { from: number; to: number }, npub: string): boolean {
  const attrs = mentionAttrs(npub);
  if (!attrs) return false;
  return editor.chain().focus().insertContentAt(range, [
    { type: "nprofile", attrs },
    { type: "text", text: " " },
  ]).run();
}
