import { describe, expect, it } from "vitest";
import type { Role } from "@applesauce/concord";
import { mentionedRoles, splitRoleMentions } from "../src/helpers/role-mentions";

const id = (c: string) => c.repeat(64);
const role = (c: string, name: string, extra: Partial<Role> = {}) =>
  ({ role_id: id(c), name, rank: "m", permissions: "0", color: 0, display: false, mentionable: false, ...extra }) as Role;

const mods = role("a", "Mods", { mentionable: true, color: 0xff0000 });
const quiet = role("b", "Quiet");
const modsTeam = role("c", "Mods Team", { mentionable: true });
const gone = role("d", "Gone", { mentionable: true, deleted: true });
const roles = [mods, quiet, modsTeam, gone];
const tags = (...cs: string[]) => cs.map((c) => ["role", id(c)]);

describe("mentionedRoles (CORD-04 §8)", () => {
  it("counts a mentionable role named in the text", () => {
    expect(mentionedRoles("hey @Mods", tags("a"), roles, false)).toEqual([{ id: id("a"), name: "Mods", color: 0xff0000 }]);
  });

  it("needs the @Name in the text and the tag on the message", () => {
    expect(mentionedRoles("hey Mods", tags("a"), roles, false)).toEqual([]);
    expect(mentionedRoles("hey @Mods", [], roles, false)).toEqual([]);
  });

  it("counts a non-mentionable role only for an author who may mention any role", () => {
    expect(mentionedRoles("hey @Quiet", tags("b"), roles, false)).toEqual([]);
    expect(mentionedRoles("hey @Quiet", tags("b"), roles, true)).toEqual([{ id: id("b"), name: "Quiet" }]);
  });

  it("skips deleted and unknown roles", () => {
    expect(mentionedRoles("@Gone @x", tags("d", "e"), roles, true)).toEqual([]);
  });

  it("lets a banned author mention nobody", () => {
    expect(mentionedRoles("hey @Mods", tags("a"), roles, true, true)).toEqual([]);
  });
});

describe("splitRoleMentions", () => {
  it("splits @Name runs and prefers the longest name", () => {
    const found = mentionedRoles("ping @Mods Team and @Mods!", tags("a", "c"), roles, false);
    expect(splitRoleMentions("ping @Mods Team and @Mods!", found)).toEqual([
      "ping ", { id: id("c"), name: "Mods Team" }, " and ", { id: id("a"), name: "Mods", color: 0xff0000 }, "!",
    ]);
  });

  it("leaves text alone without valid mentions", () => {
    expect(splitRoleMentions("@Quiet folks", [])).toEqual(["@Quiet folks"]);
  });
});

describe("mentionsMe with role mentions", async () => {
  const { mentionsMe } = await import("../src/chat/mentions");
  const me = "e".repeat(64);
  const author = "f".repeat(64);
  const ctx = (myRoles: string[], any = false, banned: string[] = []) => ({
    roles, myRoles: new Set(myRoles), banned: new Set(banned), mayMentionAny: () => any,
  });

  it("counts a valid mention of a role I hold", () => {
    expect(mentionsMe({ author, content: "hey @Mods", tags: tags("a") }, me, ctx([id("a")]))).toBe(true);
  });

  it("ignores roles I don't hold, invalid mentions, banned authors and a missing context", () => {
    expect(mentionsMe({ author, content: "hey @Mods", tags: tags("a") }, me, ctx([id("b")]))).toBe(false);
    expect(mentionsMe({ author, content: "hey @Quiet", tags: tags("b") }, me, ctx([id("b")]))).toBe(false);
    expect(mentionsMe({ author, content: "hey @Quiet", tags: tags("b") }, me, ctx([id("b")], true))).toBe(true);
    expect(mentionsMe({ author, content: "hey @Mods", tags: tags("a") }, me, ctx([id("a")], true, [author]))).toBe(false);
    expect(mentionsMe({ author, content: "hey @Mods", tags: tags("a") }, me)).toBe(false);
  });

  it("counts direct nostr: mentions and drops everything from a banned author", async () => {
    const { nip19 } = await import("nostr-tools");
    const link = { author, content: `hi nostr:${nip19.npubEncode(me)}`, tags: [] };
    expect(mentionsMe(link, me, ctx([]))).toBe(true);
    expect(mentionsMe(link, me, ctx([], false, [author]))).toBe(false);
    expect(mentionsMe({ ...link, author: me }, me, ctx([]))).toBe(false);
  });
});
