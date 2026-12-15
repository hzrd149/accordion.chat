import { describe, expect, it } from "vitest";
import { STOCK_RELAYS, buildInviteLink, newInviteToken } from "@applesauce/concord/helpers";
import { generateSecretKey, getPublicKey } from "nostr-tools";
import { markdownPreview, parseMarkdown } from "./markdown";
import { INVITE_PREVIEW_LABEL, MAX_INVITE_CARDS, isBareInvite, labelInviteLinks, planInviteCards, splitInvites } from "./invite-cards";
import { findInviteLinks } from "./discover";

const link = (host = "https://accordion.example") =>
  buildInviteLink(host, getPublicKey(generateSecretKey()), newInviteToken(), STOCK_RELAYS);
const plan = (text: string) => [...planInviteCards(text, parseMarkdown(text))];

const linkA = link();
const linkB = link("https://armada.buzz");
const bareA = linkA.slice(linkA.indexOf("naddr1"));
/** A link from Armada's own test suite (ChatContent.invites.test.tsx); its token is a test value. */
const ARMADA_LINK =
  "https://poster.place/invite/naddr1qvzqqqyzz5pzq3hjhx37t4u9uw5gthnmm3v62q3a5tqfxxqkze640quspp5rydekqqqqxw75uz#BAADAQIDAfAUHIPFIc91LplzbDY0bg";

describe("planInviteCards", () => {
  it("places a link that is the whole message as a block card", () => {
    expect(plan(linkA)).toEqual([[linkA, "block"]]);
    expect(plan(`  ${linkA}  \n`)).toEqual([[linkA, "block"]]);
  });

  it("places a link alone on its line as a block card", () => {
    expect(plan(`Come join us\n${linkA}\nsee you there`)).toEqual([[linkA, "block"]]);
    expect(plan(`<${linkA}>`)).toEqual([[linkA, "block"]]);
  });

  it("keeps a link in running text inline", () => {
    expect(plan(`Come join ${linkA} tonight`)).toEqual([[linkA, "inline"]]);
    expect(plan(`- ${linkA}`)).toEqual([[linkA, "inline"]]);
  });

  it("skips links in code spans and blocks", () => {
    expect(plan(`\`${linkA}\``)).toEqual([]);
    expect(plan("```\n" + linkA + "\n```")).toEqual([]);
    expect(plan(`\`${linkA}\`\n${linkB}`)).toEqual([[linkB, "block"]]);
  });

  it("caps the cards and dedupes repeated links", () => {
    const links = [link(), link(), link(), link()];
    const result = plan([linkA, linkA, ...links].join("\n"));
    expect(result).toHaveLength(MAX_INVITE_CARDS);
    expect(result.map(([l]) => l)).toEqual([linkA, links[0], links[1]]);
  });

  it("reads a bare naddr#fragment", () => {
    expect(isBareInvite(bareA)).toBe(true);
    expect(plan(bareA)).toEqual([[bareA, "block"]]);
  });

  it("reads a nostr: prefixed naddr#fragment", () => {
    expect(plan(`nostr:${bareA}`)).toEqual([[bareA, "block"]]);
    expect(plan(`hey\n<nostr:${bareA}>`)).toEqual([[bareA, "block"]]);
    expect(plan(`join nostr:${bareA} now`)).toEqual([[bareA, "inline"]]);
    expect(plan(`\`nostr:${bareA}\``)).toEqual([]);
  });

  it("reads an Armada-format link", () => {
    expect(isBareInvite(ARMADA_LINK)).toBe(false);
    expect(plan(`hey\n${ARMADA_LINK}`)).toEqual([[ARMADA_LINK, "block"]]);
  });

  it("ignores text without a readable invite", () => {
    expect(plan("just chatting")).toEqual([]);
    expect(plan("naddr1qqqqqq#AAAAAAAAAA")).toEqual([]);
  });
});

describe("splitInvites", () => {
  it("splits a run at its invite links", () => {
    expect(splitInvites(`a ${linkA} b ${bareA}`)).toEqual(["a ", { link: linkA }, " b ", { link: bareA }]);
    expect(splitInvites("plain")).toEqual(["plain"]);
  });

  it("matches the offsets findInviteLinks reports", () => {
    const text = `x\n${linkB}`;
    expect(findInviteLinks(text)).toMatchObject([{ link: linkB, index: 2 }]);
  });

  it("matches a bare link only at a word start, never inside another URL", () => {
    expect(findInviteLinks(`https://njump.me/${bareA}`)).toEqual([]);
    expect(splitInvites(`see https://njump.me/${bareA}`)).toEqual([`see https://njump.me/${bareA}`]);
    expect(findInviteLinks(`x${bareA}`)).toEqual([]);
    for (const text of [bareA, ` ${bareA}`, `<${bareA}>`, `(${bareA})`, `nostr:${bareA}`, `(nostr:${bareA})`])
      expect(findInviteLinks(text).map(({ link }) => link)).toEqual([bareA]);
    expect(findInviteLinks(`https://njump.me/nostr:${bareA}`)).toEqual([]);
  });

  it("splits a nostr: prefix off with its link", () => {
    expect(splitInvites(`a nostr:${bareA} b`)).toEqual(["a ", { link: bareA }, " b"]);
    expect(findInviteLinks(`a nostr:${bareA}`)).toMatchObject([{ link: bareA, index: 8 }]);
    expect(labelInviteLinks(`join nostr:${bareA}`)).toBe(`join ${INVITE_PREVIEW_LABEL}`);
  });
});

describe("one-line previews", () => {
  it("names invite links instead of showing them", () => {
    expect(labelInviteLinks(`join ${linkA}!`)).toBe(`join ${INVITE_PREVIEW_LABEL}!`);
    expect(markdownPreview(`Come join\n${linkA}`)).toBe(`Come join ${INVITE_PREVIEW_LABEL}`);
    expect(markdownPreview(bareA)).toBe(INVITE_PREVIEW_LABEL);
    expect(markdownPreview(ARMADA_LINK)).toBe(INVITE_PREVIEW_LABEL);
  });

  it("leaves links in code as written", () => {
    expect(markdownPreview(`\`${bareA}\``)).toBe(bareA);
  });
});
