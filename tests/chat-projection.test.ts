import { afterEach, describe, expect, it, vi } from "vitest";
import { BehaviorSubject, defer, finalize } from "rxjs";
import type { Rumor } from "applesauce-core/helpers";
import type { ConcordChannelMessage, ConcordCommunity } from "@applesauce/concord";
import { nip19, type EventTemplate } from "nostr-tools";
import { collectMentions } from "../src/chat/useMentions";
import { foldChannel } from "../src/chat/fold";
import { channelProjection } from "../src/chat/projection";

const rumor = (id: string, kind = 9, tags: string[][] = [], content = id): Rumor =>
  ({ id, kind, pubkey: "author", tags, content, created_at: 1 });
const row = (r: Rumor): ConcordChannelMessage => ({ rumor: r, content: r.content });
/** Attach each SDK-visible reaction to the row its last `e` tag targets, as Concord does. */
const reacted = (rows: ConcordChannelMessage[], reactions: Rumor[]): ConcordChannelMessage[] => rows.map((message) => {
  const own = reactions.filter((reaction) => reaction.tags.filter((t) => t[0] === "e").at(-1)?.[1] === message.rumor.id);
  return own.length ? { ...message, reactions: own } : message;
});
const reply = rumor("reply", 1111, [
  ["E", "message", "", "author"], ["K", "9"], ["P", "author"],
  ["e", "message", "", "author"], ["k", "9"], ["p", "author"],
]);

describe("SDK channel presentation adapter", () => {
  afterEach(() => vi.useRealTimers());

  it("keeps authenticated originals while using SDK edits for text, emoji and mentions", () => {
    const pubkey = "a".repeat(64);
    const content = `nostr:${nip19.npubEncode(pubkey)}`;
    const original = rumor("message");
    const edit = rumor("edit", 3302, [["emoji", "party", "https://example.com/party.png"]], content);
    const visible = [{ rumor: original, edit, content }];
    const messages = foldChannel(visible).messages;
    expect(messages[0].raw).toBe(original);
    expect(messages[0].content).toBe("message");
    expect(messages[0].edited).toBe(content);
    expect(messages[0].emojiTags).toEqual(edit.tags);
    expect(collectMentions([["channel", messages]], pubkey)[0].content).toBe(content);
    expect(collectMentions([["channel", foldChannel([]).messages]], pubkey)).toEqual([]);
  });

  it("groups visible reactions and threaded replies without retaining hidden roots", () => {
    const reactions = [rumor("react", 7, [["e", "message"]], "👍"), rumor("duplicate", 7, [["e", "message"]], "👍")];
    const view = foldChannel(reacted([row(rumor("message")), { ...row(reply), content: "edited reply" }], reactions));
    expect(view.messages[0].threadReplyCount).toBe(1);
    expect(view.messages[0].reactions[0].count).toBe(1);
    expect(view.threads.get("message")?.[0].content).toBe("edited reply");
    expect(foldChannel([row(reply)]).threads.size).toBe(0);
  });

  it("preserves unchanged rows, attachment metadata, and thread arrays across updates", () => {
    const message = row(rumor("message"));
    const other = row(rumor("other"));
    const comment = row(reply);
    const initial = foldChannel([message, other, comment]);
    expect(foldChannel([message, other, comment], initial)).toBe(initial);

    const reaction = rumor("react", 7, [["e", "message"]], "👍");
    const withReaction = foldChannel(reacted([message, other, comment], [reaction]), initial);
    expect(withReaction.messages[0]).not.toBe(initial.messages[0]);
    expect(withReaction.messages[0].attachments).toBe(initial.messages[0].attachments);
    expect(withReaction.messages[1]).toBe(initial.messages[1]);
    expect(withReaction.threads).toBe(initial.threads);

    const edit = rumor("edit", 3302, [], "edited");
    const edited = foldChannel(reacted([message, other, { ...comment, edit, content: "edited" }], [reaction]), withReaction);
    expect(edited.messages).toBe(withReaction.messages);
    expect(edited.threads.get("message")?.[0].content).toBe("edited");
    expect(edited.threads.get("message")?.[0].attachments).toBe(initial.threads.get("message")?.[0].attachments);

    const removed = foldChannel([other], edited);
    expect(removed.messages).toEqual([initial.messages[1]]);
    expect(removed.threads.size).toBe(0);
  });

  it("projects reply votes, deduplicates authors and observes vote removal without mutating snapshots", () => {
    const rows = [row(rumor("message")), row(reply)];
    const vote = rumor("vote", 7, [["e", "message"], ["e", "reply"]], "+");
    const duplicate = { ...vote, id: "duplicate" };
    const visible = reacted(rows, [vote, duplicate]);
    const initial = foldChannel(visible);
    expect(initial.messages[0].reactions).toEqual([]);
    expect(initial.threads.get("message")?.[0].reactions).toEqual([
      { emoji: "+", count: 1, authors: ["author"], url: undefined },
    ]);
    expect(foldChannel(visible, initial)).toBe(initial);
    const removed = foldChannel(rows, initial);
    expect(removed.threads.get("message")?.[0].reactions).toEqual([]);
    expect(initial.threads.get("message")?.[0].reactions[0].count).toBe(1);
    expect(removed.messages).toBe(initial.messages);
  });

  it("updates aggregates without mutating previous snapshots or replacing unchanged reaction arrays", () => {
    const message = row(rumor("message"));
    const reaction = rumor("reaction", 7, [["e", "message"]], "👍");
    const initial = foldChannel(reacted([message], [reaction]));
    const withReply = foldChannel(reacted([message, row(reply)], [reaction]), initial);
    expect(initial.messages[0].threadReplyCount).toBe(0);
    expect(withReply.messages[0].threadReplyCount).toBe(1);
    expect(withReply.messages[0].reactions).toBe(initial.messages[0].reactions);

    const otherAuthor = { ...reaction, id: "second", pubkey: "other" };
    const twoAuthors = foldChannel(reacted([message, row(reply)], [reaction, otherAuthor]), withReply);
    expect(withReply.messages[0].reactions[0].authors).toEqual(["author"]);
    expect(twoAuthors.messages[0].reactions[0].authors).toEqual(["author", "other"]);
    expect(twoAuthors.threads).toBe(withReply.threads);

    const removed = foldChannel([message], twoAuthors);
    expect(removed.messages[0].reactions).toEqual([]);
    expect(removed.messages[0].threadReplyCount).toBe(0);
    expect(twoAuthors.messages[0].threadReplyCount).toBe(1);
  });

  it("skips folding 5000 equivalent SDK rows across tasks but observes edits, effects and removals", async () => {
    vi.useFakeTimers();
    const visible = Array.from({ length: 5000 }, (_, index) => row(rumor(`message-${index}`)));
    // Tag parsing is part of the fold, not the input equality check.
    const parseTags = vi.spyOn(visible[0].rumor.tags, "filter");
    const messages$ = new BehaviorSubject(visible);
    const channel = { id: "channel", messages$ };
    const community = { channels$: new BehaviorSubject([channel]) } as unknown as ConcordCommunity;
    const views: ReturnType<typeof foldChannel>[] = [];
    const sub = channelProjection(community, "channel").subscribe((view) => views.push(view));
    await vi.runAllTimersAsync();
    parseTags.mockClear();
    for (let i = 0; i < 5; i++) {
      messages$.next(visible.map((message) => ({ ...message })));
      await vi.runAllTimersAsync();
    }
    expect(views).toHaveLength(1);
    expect(parseTags).not.toHaveBeenCalled();

    const edit = rumor("edit", 3302, [["emoji", "party", "https://example.com/party.png"]], "edited");
    messages$.next([{ ...visible[0], edit, content: edit.content }, ...visible.slice(1)]);
    await vi.runAllTimersAsync();
    expect(views.at(-1)?.messages[0].edited).toBe("edited");
    expect(views.at(-1)?.messages[0].emojiTags).toEqual(edit.tags);
    messages$.next([{ ...messages$.value[0], reactions: [rumor("react", 7, [["e", "message-0"]], "👍")] }, ...visible.slice(1)]);
    await vi.runAllTimersAsync();
    expect(views.at(-1)?.messages[0].reactions[0].count).toBe(1);
    expect(views.at(-1)?.messages[1]).toBe(views[0].messages[1]);
    messages$.next([]);
    await vi.runAllTimersAsync();
    expect(views.at(-1)?.messages).toEqual([]);
    sub.unsubscribe();
    parseTags.mockRestore();
  });

  it("shares SDK subscriptions and follows removals/restorations without a second authority fold", async () => {
    vi.useFakeTimers();
    let active = 0;
    const messages$ = new BehaviorSubject([row(rumor("message"))]);
    const channel = {
      id: "channel",
      messages$: defer(() => { active++; return messages$.pipe(finalize(() => active--)); }),
    };
    const community = { channels$: new BehaviorSubject([channel]) } as unknown as ConcordCommunity;
    const views: number[] = [];
    const a = channelProjection(community, "channel").subscribe((view) => views.push(view.messages.length));
    const b = channelProjection(community, "channel").subscribe();
    expect(active).toBe(1);
    await vi.runAllTimersAsync();
    messages$.next([]);
    await vi.runAllTimersAsync();
    messages$.next([row(rumor("message"))]);
    await vi.runAllTimersAsync();
    expect(views).toEqual([1, 0, 1]);
    for (let i = 0; i < 100; i++) messages$.next([...messages$.value]);
    await vi.runAllTimersAsync();
    // Equivalent SDK emissions are coalesced without notifying React again.
    expect(views).toEqual([1, 0, 1]);
    a.unsubscribe(); b.unsubscribe();
    expect(active).toBe(0);
  });

  it("waits for a channel discovered during sync and releases it when removed", async () => {
    vi.useFakeTimers();
    const channel = { id: "channel", messages$: new BehaviorSubject([row(rumor("message"))]) };
    const channels$ = new BehaviorSubject<typeof channel[]>([]);
    const community = { channels$ } as unknown as ConcordCommunity;
    const views: number[] = [];
    const sub = channelProjection(community, "channel").subscribe((view) => views.push(view.messages.length));
    await vi.runAllTimersAsync();
    channels$.next([channel]);
    await vi.runAllTimersAsync();
    channels$.next([]);
    await vi.runAllTimersAsync();
    expect(views).toEqual([0, 1, 0]);
    sub.unsubscribe();
  });
});
