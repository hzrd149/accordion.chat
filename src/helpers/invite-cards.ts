// Which Concord invite links in a message become inline community cards. Pure: no React, no I/O.
// `components/MessageContent.tsx` renders the cards; `helpers/markdown.ts` labels links in one-line previews.
import type { Nodes, Root } from "mdast";
import { findInviteLinks } from "./discover";

/** Most invite cards one message shows; later links stay as written. */
export const MAX_INVITE_CARDS = 3;

/**
 * `block`: the link is alone on its line, so its card replaces it in place.
 * `inline`: the link sits in running text, which keeps it; its card follows the message.
 */
export type InviteCardMode = "block" | "inline";

/** Cheap pre-check: every invite link carries an naddr. */
const mayHoldInvite = (text: string) => /naddr1/i.test(text);

/** Source ranges [start, end) of code spans and blocks, whose text is never a card. */
function codeRanges(tree: Root): [number, number][] {
  const ranges: [number, number][] = [];
  const walk = (node: Nodes) => {
    if (node.type === "code" || node.type === "inlineCode") {
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (start !== undefined && end !== undefined) ranges.push([start, end]);
      return;
    }
    if ("children" in node) for (const child of node.children as Nodes[]) walk(child);
  };
  walk(tree);
  return ranges;
}

/** Where the invite link at `index` starts as written: before its `nostr:` prefix, if any. */
function linkStart(text: string, index: number): number {
  return text.slice(Math.max(0, index - 6), index).toLowerCase() === "nostr:" ? index - 6 : index;
}

/** Whether the invite link at `index` is the only thing on its source line (optionally as `<link>`). */
function aloneOnLine(text: string, index: number, link: string): boolean {
  const start = text.lastIndexOf("\n", index - 1) + 1;
  const newline = text.indexOf("\n", index);
  const line = text.slice(start, newline === -1 ? text.length : newline).trim();
  const written = text.slice(linkStart(text, index), index + link.length);
  return line === written || line === `<${written}>`;
}

/**
 * The invite links of a message that get cards, in order of appearance, with
 * how each is placed: distinct links outside code, at most `MAX_INVITE_CARDS`.
 * `tree` is the message's parsed markdown.
 */
export function planInviteCards(text: string, tree: Root): Map<string, InviteCardMode> {
  const plan = new Map<string, InviteCardMode>();
  if (!mayHoldInvite(text)) return plan;
  const code = codeRanges(tree);
  for (const { link, index } of findInviteLinks(text)) {
    if (plan.size >= MAX_INVITE_CARDS) break;
    if (plan.has(link)) continue;
    const from = linkStart(text, index);
    if (code.some(([start, end]) => from < end && index + link.length > start)) continue;
    plan.set(link, aloneOnLine(text, index, link) ? "block" : "inline");
  }
  return plan;
}

/** A run of text split at its invite links: plain strings and `{ link }` matches (a `nostr:` prefix goes with its link). */
export function splitInvites(value: string): (string | { link: string })[] {
  if (!mayHoldInvite(value)) return [value];
  const parts: (string | { link: string })[] = [];
  let last = 0;
  for (const { link, index } of findInviteLinks(value)) {
    const start = linkStart(value, index);
    if (start > last) parts.push(value.slice(last, start));
    parts.push({ link });
    last = index + link.length;
  }
  if (last < value.length) parts.push(value.slice(last));
  return parts;
}

/** A bare `naddr1…#fragment` link, as opposed to a full URL. */
export const isBareInvite = (link: string) => !link.includes("://");

/** The short label an invite link shows as in one-line previews. */
export const INVITE_PREVIEW_LABEL = "Invite link";

/** `value` with each invite link replaced by its one-line preview label. */
export function labelInviteLinks(value: string): string {
  return splitInvites(value).map((part) => typeof part === "string" ? part : INVITE_PREVIEW_LABEL).join("");
}
