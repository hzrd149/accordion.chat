import { describe, expect, it, vi } from "vitest";
import { of } from "rxjs";
import type { ConcordChannel } from "@applesauce/concord";
import type { Rumor } from "applesauce-core/helpers";
import { toggleVote } from "../src/chat/votes";

const target: Rumor = { id: "post", kind: 9, pubkey: "writer", content: "", tags: [], created_at: 1 };
const vote = (id: string, content: string): Rumor => ({
  id, content, kind: 7, pubkey: "me", tags: [["e", target.id]], created_at: 2,
});
function channel(effects: Rumor[]) {
  return {
    timeline$: vi.fn(() => of(effects)),
    deleteMessage: vi.fn(async () => {}),
    react: vi.fn(async () => {}),
  };
}

describe("forum vote actions", () => {
  it("removes duplicate votes when toggling off, leaving other reactions alone", async () => {
    const first = vote("first", "+");
    const second = vote("second", "+");
    const sdk = channel([first, second, vote("heart", "❤️")]);
    await toggleVote(sdk as unknown as ConcordChannel, target, "me", "+");
    expect(sdk.deleteMessage.mock.calls).toEqual([[first], [second]]);
    expect(sdk.react).not.toHaveBeenCalled();
  });

  it("switches sides after removing the old vote and ignores deleted votes", async () => {
    const down = vote("down", "-");
    const sdk = channel([
      down, vote("old-up", "+"),
      { ...vote("delete", ""), kind: 5, tags: [["e", "old-up"]] },
    ]);
    await toggleVote(sdk as unknown as ConcordChannel, target, "me", "+");
    expect(sdk.deleteMessage.mock.calls).toEqual([[down]]);
    expect(sdk.react).toHaveBeenCalledWith(target, "+");
    expect(sdk.deleteMessage.mock.invocationCallOrder[0]).toBeLessThan(sdk.react.mock.invocationCallOrder[0]);
  });

  it("does not publish a conflicting vote if removal fails", async () => {
    const sdk = channel([vote("up", "+")]);
    sdk.deleteMessage.mockRejectedValueOnce(new Error("offline"));
    await expect(toggleVote(sdk as unknown as ConcordChannel, target, "me", "-")).rejects.toThrow("offline");
    expect(sdk.react).not.toHaveBeenCalled();
  });
});
