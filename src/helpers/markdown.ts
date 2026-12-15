// Markdown for message text: CommonMark plus GFM tables, strikethrough and task lists.
// Parsing only; components/MessageContent.tsx renders the tree with React elements, so
// raw HTML in a message is never interpreted.

import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import type { Link, Nodes, Root } from "mdast";
import { labelInviteLinks } from "./invite-cards";

// singleTilde off: "~5 minutes" must not start a strikethrough; only ~~text~~ does.
const processor = unified().use(remarkParse).use(remarkGfm, { singleTilde: false });

export function parseMarkdown(text: string): Root {
  return processor.runSync(processor.parse(text)) as Root;
}

/** The source text a node was parsed from, for rendering it literally. */
export function sourceOf(text: string, node: Nodes): string {
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  return start === undefined || end === undefined ? "" : text.slice(start, end);
}

/** Plain text of a node's children (for comparing a link's label with its URL). */
export function plainText(node: Nodes): string {
  if ("value" in node && typeof node.value === "string") return node.value;
  if ("children" in node) return (node.children as Nodes[]).map(plainText).join("");
  return "";
}

/** A link written as a bare URL or email (GFM autolink literal or `<url>`), not `[label](url)`. */
export function isAutolink(link: Link): boolean {
  const label = plainText(link);
  return label === link.url || `mailto:${label}` === link.url || `http://${label}` === link.url;
}

const HOST_LIKE = /^(?:[a-z][a-z0-9+.-]*:\/\/)?((?:[a-z0-9-]+\.)+[a-z]{2,})(?:[/:?#]|$)/i;
const bareHost = (host: string) => host.toLowerCase().replace(/^www\./, "");

/**
 * The URL a `[label](url)` link may open, or undefined to show its source instead:
 * only http(s), and never when the label names a different host than the link
 * (`[bank.com](https://evil.example)`).
 */
export function safeLinkHref(url: string, label: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return undefined;
  const named = HOST_LIKE.exec(label.trim())?.[1];
  if (named && bareHost(named) !== bareHost(parsed.hostname)) return undefined;
  return parsed.href;
}

/** A message's text without markdown syntax, blocks joined by spaces, for one-line previews.
 *  Invite links outside code read as "Invite link". */
export function markdownPreview(text: string): string {
  const flatten = (node: Nodes): string => {
    if (node.type === "break") return " ";
    if (node.type === "image") return node.alt ?? "";
    // Invite links carry secrets and are long; previews name them instead.
    if (node.type === "text") return labelInviteLinks(node.value);
    if ("value" in node && typeof node.value === "string") return node.value;
    if (!("children" in node)) return "";
    const block = node.type === "root" || node.type === "list" || node.type === "listItem" || node.type === "blockquote"
      || node.type === "table" || node.type === "tableRow";
    return (node.children as Nodes[]).map(flatten).join(block ? " " : "");
  };
  return flatten(parseMarkdown(text)).replace(/\s+/g, " ").trim();
}
