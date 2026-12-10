// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { Editor } from "@tiptap/core";
import { nip19 } from "nostr-tools";
import { docRoleIds, docToText, findMentionQuery, insertMention, insertChannelMention, insertRoleMention, messageEditorExtensions, textToDoc } from "../src/helpers/message-editor";

const alice = "a".repeat(64);
const bob = "b".repeat(64);
const npubA = nip19.npubEncode(alice);
const nprofileB = nip19.nprofileEncode({ pubkey: bob, relays: ["wss://relay.example"] });

let editor: Editor | undefined;
afterEach(() => editor?.destroy());

function make(text: string) {
  editor = new Editor({ extensions: messageEditorExtensions(), content: textToDoc(text) });
  return editor;
}

function mentions(e: Editor) {
  const found: string[] = [];
  e.state.doc.descendants((node) => {
    if (node.type.name === "nprofile") found.push(node.attrs.pubkey);
  });
  return found;
}

describe("message editor document", () => {
  it.each([
    "",
    "plain text",
    `see <#${alice}> and nostr:${npubA}\n<#${bob}>!`,
    "plain #general and malformed <#abc>",
    `hi nostr:${npubA} and nostr:${nprofileB}!`,
    `line one\n\nnostr:${npubA}\nlast :wave:`,
    `not a mention: https://example.com/nostr:${npubA} or bare ${npubA}`,
  ])("round-trips %j", (text) => {
    expect(docToText(make(text))).toBe(text);
  });

  it("turns stored nostr: profile links into mention nodes", () => {
    const e = make(`hi nostr:${npubA} and nostr:${nprofileB} nostr:npub1invalid`);
    expect(mentions(e)).toEqual([alice, bob]);
  });

  it("finds the @query before the caret and replaces it with a mention", () => {
    const e = make("hello @ali");
    e.commands.setTextSelection(e.state.doc.content.size - 1);
    const query = findMentionQuery(e);
    expect(query).toMatchObject({ query: "ali" });
    insertMention(e, query!, npubA);
    expect(docToText(e)).toBe(`hello nostr:${npubA} `);
    expect(findMentionQuery(e)).toBeNull();
  });

  it("counts earlier mentions when locating a later @query", () => {
    const e = make(`nostr:${npubA} hi @b`);
    e.commands.setTextSelection(e.state.doc.content.size - 1);
    const query = findMentionQuery(e)!;
    insertMention(e, query, nip19.npubEncode(bob));
    expect(docToText(e)).toBe(`nostr:${npubA} hi nostr:${nip19.npubEncode(bob)} `);
  });

  it("ignores an @ inside a word", () => {
    const e = make("mail@ex");
    e.commands.setTextSelection(e.state.doc.content.size - 1);
    expect(findMentionQuery(e)).toBeNull();
  });

  it("inserts a channel chip after a profile chip without changing surrounding text", () => {
    const e = make(`nostr:${npubA} see #gen suffix`);
    e.commands.setTextSelection(11);
    const query = findMentionQuery(e)!;
    expect(query).toMatchObject({ kind: "channel", query: "gen" });
    expect(insertChannelMention(e, query, bob)).toBe(true);
    expect(docToText(e)).toBe(`nostr:${npubA} see <#${bob}>  suffix`);
    const nodes: string[] = [];
    e.state.doc.descendants((node) => { if (node.type.name === "channelMention") nodes.push(node.attrs.id); });
    expect(nodes).toEqual([bob]);
  });

  it("ignores URL fragments and rejects malformed channel IDs", () => {
    const e = make("https://example.com/#gen");
    e.commands.setTextSelection(e.state.doc.content.size - 1);
    expect(findMentionQuery(e)).toBeNull();
    expect(insertChannelMention(e, { from: 1, to: 1 }, "../settings")).toBe(false);
  });

  it("loads @Name as a role chip only for the draft's roles and round-trips it", () => {
    const mods = { id: alice, name: "Mods" };
    const plus = { id: bob, name: "C++ (devs)" };
    editor = new Editor({ extensions: messageEditorExtensions(), content: textToDoc("hi @Mods, @C++ (devs) and @Other", [mods, plus]) });
    expect(docRoleIds(editor)).toEqual([alice, bob]);
    expect(docToText(editor)).toBe("hi @Mods, @C++ (devs) and @Other");
    editor.destroy();
    editor = new Editor({ extensions: messageEditorExtensions(), content: textToDoc("hi @Mods") });
    expect(docRoleIds(editor)).toEqual([]);
  });

  it("replaces an @query with a role chip", () => {
    const e = make("ping @mo");
    e.commands.setTextSelection(e.state.doc.content.size - 1);
    expect(insertRoleMention(e, findMentionQuery(e)!, { id: alice, name: "Mods" })).toBe(true);
    expect(docToText(e)).toBe("ping @Mods ");
    expect(docRoleIds(e)).toEqual([alice]);
    expect(insertRoleMention(e, { from: 1, to: 1 }, { id: "nope", name: "X" })).toBe(false);
  });
});
