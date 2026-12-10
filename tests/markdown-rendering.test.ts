// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { nip19 } from "nostr-tools";
import { MessageContent } from "../src/components/MessageContent";
import { safeLinkHref } from "../src/helpers/markdown";

vi.mock("../src/components/User", () => ({ UserName: () => "Alice", UserAvatar: () => null }));
vi.mock("../src/hooks/use-attachment-sources", () => ({ useAttachmentSources: () => new Map() }));

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});
async function render(text: string) {
  await act(async () => root.render(createElement(MessageContent, { text, attachments: [] })));
  return host;
}

it("formats emphasis, strong, strikethrough and inline code, leaving code literal", async () => {
  const el = await render("*it* **bold** ~~gone~~ `**not bold**` ~5 min");
  expect(el.querySelector("em")?.textContent).toBe("it");
  expect(el.querySelector("strong")?.textContent).toBe("bold");
  expect(el.querySelector("del")?.textContent).toBe("gone");
  expect(el.querySelector("code")?.textContent).toBe("**not bold**");
  expect(el.textContent).toContain("~5 min");
});

it("renders headings, lists, task items, quotes, code blocks, rules and tables", async () => {
  const el = await render([
    "# Title", "", "- one", "- two", "", "1. first", "", "- [x] done", "",
    "> quoted", "", "```", "a *b*", "```", "", "---", "", "| a | b |", "| - | -: |", "| 1 | 2 |",
  ].join("\n"));
  expect(el.querySelector('[role="heading"][aria-level="1"]')?.textContent).toBe("Title");
  expect([...el.querySelectorAll("ul > li")].map((li) => li.textContent)).toEqual(["one", "two", "done"]);
  expect(el.querySelector("ol > li")?.textContent).toBe("first");
  expect((el.querySelector('input[type="checkbox"]') as HTMLInputElement).checked).toBe(true);
  expect(el.querySelector("blockquote")?.textContent).toBe("quoted");
  expect(el.querySelector("pre code")?.textContent).toBe("a *b*");
  expect(el.querySelector("hr")).not.toBeNull();
  expect([...el.querySelectorAll("th, td")].map((c) => c.textContent)).toEqual(["a", "b", "1", "2"]);
  expect((el.querySelectorAll("td")[1] as HTMLElement).style.textAlign).toBe("right");
});

it("keeps line breaks, bare URLs and mentions inside formatting", async () => {
  const npub = nip19.npubEncode("a".repeat(64));
  const el = await render(`line one\nline two **see https://example.com/a_b and nostr:${npub}**`);
  expect(el.textContent).toContain("line one\nline two");
  const link = el.querySelector("strong a") as HTMLAnchorElement;
  expect(link.href).toBe("https://example.com/a_b");
  expect(el.querySelector("strong")?.textContent).toContain("@Alice");
});

it("links [label](url) only when the label doesn't name another host, and never renders raw HTML", async () => {
  const el = await render("[docs](https://example.com/d) [bank.com](https://evil.test/) <b>hi</b> ![pic](https://img.test/x.png)");
  const links = [...el.querySelectorAll("a")].map((a) => [a.textContent, a.getAttribute("href")]);
  expect(links).toContainEqual(["docs", "https://example.com/d"]);
  expect(links).not.toContainEqual(["bank.com", "https://evil.test/"]);
  expect(el.textContent).toContain("[bank.com]");
  expect(el.querySelector("b")).toBeNull();
  expect(el.textContent).toContain("<b>hi</b>");
  expect(el.querySelector("img")).toBeNull();
  expect(links).toContainEqual(["pic", "https://img.test/x.png"]);
});

it("accepts only http(s) labelled links", () => {
  expect(safeLinkHref("javascript:alert(1)", "click")).toBeUndefined();
  expect(safeLinkHref("https://www.example.com/x", "example.com")).toBe("https://www.example.com/x");
  expect(safeLinkHref("https://example.com", "https://other.com")).toBeUndefined();
});

it("previews a message on one line without markdown syntax", async () => {
  const { markdownPreview } = await import("../src/helpers/markdown");
  expect(markdownPreview("# Plan\n\n- **ship** it\n- `test`\n\n> [docs](https://x.test)")).toBe("Plan ship it test docs");
});

it("shows each typed blank line as an empty line", async () => {
  const el = await render("one\ntwo\n\n\n\nthree\n\nfour");
  const blocks = [...(el.firstElementChild as HTMLElement).children] as HTMLElement[];
  expect(blocks.map((b) => b.textContent)).toEqual(["one\ntwo", "three", "four"]);
  expect(blocks.map((b) => b.style.marginTop)).toEqual(["", "3lh", "1lh"]);
});

it("folds a long message behind Read more, and not when collapse is off", async () => {
  const { isLongMessage } = await import("../src/components/MessageContent");
  const long = Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\n");
  expect(isLongMessage(long)).toBe(true);
  expect(isLongMessage("x".repeat(1501))).toBe(true);
  expect(isLongMessage("short\nmessage")).toBe(false);
  const el = await render(long);
  const button = [...el.querySelectorAll("button")].find((b) => b.textContent === "Read more")!;
  expect(el.querySelector("[data-folded]")).not.toBeNull();
  await act(async () => button.click());
  expect(el.querySelector("[data-folded]")).toBeNull();
  expect(button.textContent).toBe("Show less");
  await act(async () => root.render(createElement(MessageContent, { text: long, attachments: [], collapse: false })));
  expect(el.querySelector("button")).toBeNull();
});
