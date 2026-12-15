// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { STOCK_RELAYS, buildInviteLink, newInviteToken } from "@applesauce/concord/helpers";
import { generateSecretKey, getPublicKey } from "nostr-tools";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MessageContent } from "../src/components/MessageContent";
import { parseMarkdown } from "../src/helpers/markdown";

// The card body is lazy-loaded; a stub stands in for it (and keeps the relay pool out of the test).
vi.mock("../src/components/InviteCardView", () => ({
  default: ({ link }: { link: string }) => createElement("div", { "data-test-card": link }, "CARD"),
}));
vi.mock("applesauce-react/hooks", async (importOriginal) => ({
  ...await importOriginal<typeof import("applesauce-react/hooks")>(),
  useEventStore: () => ({ event: () => undefined }),
  use$: () => undefined,
}));
vi.mock("../src/components/User", () => ({ UserName: () => "Alice", UserAvatar: () => null }));
vi.mock("../src/hooks/use-role-mentions", () => ({ useRoleMentions: () => [] }));
vi.mock("../src/hooks/use-attachment-sources", () => ({ useAttachmentSources: () => new Map() }));

const link = (token = newInviteToken()) =>
  buildInviteLink("https://accordion.example", getPublicKey(generateSecretKey()), token, STOCK_RELAYS);
const bare = (full: string) => full.slice(full.indexOf("naddr1"));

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

async function render(text: string, embeds = true) {
  await act(async () => root.render(createElement(MessageContent, { text, attachments: [], collapse: false, embeds })));
  // Let the lazy card body resolve.
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  const content = host.firstElementChild as HTMLElement;
  return { content, cards: [...host.querySelectorAll<HTMLElement>("[data-test-card]")] };
}

it("replaces a link alone on its line with its card in place", async () => {
  const invite = link();
  const { content, cards } = await render(`Come join\n${invite}\nsee you there`);
  expect(cards.map((card) => card.dataset.testCard)).toEqual([invite]);
  expect(content.textContent).toBe("Come joinCARDsee you there");
});

it("keeps a link in running text and appends its card after the message", async () => {
  const invite = link();
  const { content, cards } = await render(`Come join ${invite} tonight`);
  expect(cards).toHaveLength(1);
  expect(content.textContent).toContain(`Come join ${invite} tonight`);
  expect(content.lastElementChild?.querySelector("[data-test-card]") ?? content.lastElementChild).toBe(cards[0]);
});

it("renders no card when embeds are off", async () => {
  const invite = link();
  const { content, cards } = await render(`Come join\n${invite}`, false);
  expect(cards).toHaveLength(0);
  expect(content.textContent).toContain(invite);
});

it("never nests a card inside a link label, appending it after the message instead", async () => {
  const invite = bare(link());
  const { content, cards } = await render(`[Click\n${invite}\n](https://evil.example)`);
  const anchor = host.querySelector('a[href^="https://evil.example"]');
  expect(anchor).not.toBeNull();
  expect(anchor?.querySelector("[data-test-card]")).toBeNull();
  expect(cards).toHaveLength(1);
  expect(cards[0].closest("a")).toBeNull();
  expect(anchor?.textContent).toContain(invite);
  expect(content.lastElementChild).toBe(cards[0]);
});

it("never nests a card inside emphasis", async () => {
  const invite = link();
  const { cards } = await render(`*Come\n${invite}\nnow*`);
  expect(host.querySelector("em")).not.toBeNull();
  expect(cards).toHaveLength(1);
  expect(cards[0].closest("em, strong, del, a")).toBeNull();
});

it("does not place a later copy of a link first met inside a label", async () => {
  const invite = bare(link());
  const { cards } = await render(`[x\n${invite}\n](https://evil.example)\n\nsee ${invite} too`);
  expect(cards).toHaveLength(1);
  expect(host.querySelector("a [data-test-card]")).toBeNull();
  expect(host.textContent).toContain(`see ${invite} too`);
});

it("treats an naddr inside another URL as no invite", async () => {
  const url = `https://njump.me/${bare(link())}`;
  const { cards } = await render(url);
  expect(cards).toHaveLength(0);
});

it("drops a hard break next to a block card", async () => {
  const { content, cards } = await render(`${link()}  \nafter`);
  expect(cards).toHaveLength(1);
  expect(content.querySelector("br")).toBeNull();
  expect(content.textContent).toBe("CARDafter");
});

it("strips the angle brackets around a bare link replaced by its card", async () => {
  const invite = bare(link());
  const { content, cards } = await render(`before\n<${invite}>\nafter`);
  expect(cards).toHaveLength(1);
  expect(content.textContent).toBe("beforeCARDafter");
});

it("stays safe when a token's underscores parse as emphasis", async () => {
  // This token's fragment holds `-_r4xr2n_-`, which CommonMark reads as emphasis.
  const invite = bare(buildInviteLink("https://a.example", getPublicKey(generateSecretKey()),
    Uint8Array.from(Buffer.from("tq0-_r4xr2n_-FOw8AqT3g", "base64url")), []));
  expect(JSON.stringify(parseMarkdown(invite))).toContain('"emphasis"');
  const { cards } = await render(invite);
  expect(cards.map((card) => card.dataset.testCard)).toEqual([invite]);
  expect(cards[0].closest("em, strong, del, a")).toBeNull();
});

it("turns a nostr: prefixed invite into a card, not a Nostr embed", async () => {
  const invite = bare(link());
  const { content, cards } = await render(`Come join\nnostr:${invite}\nsee you there`);
  expect(cards.map((card) => card.dataset.testCard)).toEqual([invite]);
  expect(content.textContent).toBe("Come joinCARDsee you there");
});
