import { describe, expect, it } from "vitest";
import type { Rumor } from "applesauce-core/helpers";
import { participatedThreads, threadHasNew, type ThreadRow } from "../src/chat/threads";

const me = "a".repeat(64);
const bob = "b".repeat(64);
const carol = "c".repeat(64);
const channel = "d".repeat(64);
const hex = (n: number) => n.toString(16).padStart(64, "0");

function row(rumor: Rumor): ThreadRow {
  return { rumor };
}
function msg(id: number, pubkey: string, at: number, subject?: string): ThreadRow {
  const tags = [["channel", channel], ...(subject ? [["subject", subject]] : [])];
  return row({ id: hex(id), pubkey, kind: 9, created_at: at, content: "", tags });
}
function reply(id: number, pubkey: string, at: number, root: ThreadRow): ThreadRow {
  const r = root.rumor;
  return row({ id: hex(id), pubkey, kind: 1111, created_at: at, content: "", tags: [
    ["channel", channel],
    ["E", r.id, "", r.pubkey], ["K", "9"], ["P", r.pubkey],
    ["e", r.id, "", r.pubkey], ["k", "9"], ["p", r.pubkey],
  ] });
}

describe("participatedThreads", () => {
  it("lists threads I started or replied in, newest activity first", () => {
    const r1 = msg(1, me, 1), r2 = msg(2, bob, 2), r3 = msg(3, bob, 4), r4 = msg(4, me, 6);
    const rows = [r1, reply(11, bob, 5, r1), reply(12, carol, 7, r1), r2, reply(13, me, 3, r2), r3, reply(14, carol, 9, r3), r4];
    const threads = participatedThreads([["general", rows]], me);
    expect(threads.map((t) => t.rootId)).toEqual([hex(1), hex(2)]);
    expect(threads[0]).toMatchObject({ channelId: "general", replyCount: 2, lastMs: 7000, lastAuthor: carol, repliers: [carol, bob], post: false });
  });

  it("includes my titled posts without replies and drops replies whose root isn't loaded", () => {
    const post = msg(1, me, 1, "Hello");
    const orphan = reply(2, me, 2, msg(9, bob, 1));
    expect(participatedThreads([["forum", [post, orphan]]], me).map((t) => [t.rootId, t.post, t.replyCount])).toEqual([[hex(1), true, 0]]);
  });
});

describe("threadHasNew", () => {
  it("is new for another member's reply after my cursor", () => {
    const r = msg(1, me, 1);
    const [thread] = participatedThreads([["g", [r, reply(2, bob, 10, r)]]], me);
    expect(threadHasNew(thread, me, 5000)).toBe(true);
    expect(threadHasNew(thread, me, 10000)).toBe(false);
  });

  it("is never new for my own last reply or a thread without replies", () => {
    const r = msg(1, bob, 1);
    const [mine] = participatedThreads([["g", [r, reply(2, me, 10, r)]]], me);
    expect(threadHasNew(mine, me, 0)).toBe(false);
    const [post] = participatedThreads([["g", [msg(3, me, 1, "Post")]]], me);
    expect(threadHasNew(post, me, 0)).toBe(false);
  });
});
