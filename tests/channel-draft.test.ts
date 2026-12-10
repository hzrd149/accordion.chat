import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { ConcordChannelDraft } from "@applesauce/concord";
import { useChannelDraft } from "../src/hooks/use-channel-draft";

// Mount only the hook's synchronous write boundary; loading/rendering is not
// under test. Refs retain edits while async SDK persistence/publication waits.
function fixture() {
  const set = vi.fn().mockResolvedValue(undefined);
  const send = vi.fn().mockResolvedValue(undefined);
  const clear = vi.fn().mockResolvedValue(undefined);
  const draft = { set, send, clear, load: vi.fn() } as unknown as ConcordChannelDraft;
  let result!: ReturnType<typeof useChannelDraft>;
  function Probe() {
    result = useChannelDraft(draft);
    return null;
  }
  renderToStaticMarkup(createElement(Probe));
  return { controls: result, set, send, clear };
}

describe("channel draft publication boundary", () => {
  it("persists thread emoji definitions before invoking the SDK sender", async () => {
    const { controls, set, send } = fixture();
    const emojis = [{ shortcode: "wave", url: "https://example.com/wave.png" }];
    controls.update({ text: "Hello :wave:", emojis });
    await controls.send();
    expect(set).toHaveBeenLastCalledWith({ text: "Hello :wave:", files: [], emojis });
    expect(send).toHaveBeenCalledWith(undefined);
    expect(set.mock.invocationCallOrder.at(-1)).toBeLessThan(send.mock.invocationCallOrder[0]);
  });

  it("queues the SDK send of the saved snapshot before persisting newer typing", async () => {
    const { controls, set, send } = fixture();
    const files = [new File(["image"], "image.png")];
    const emojis = [{ shortcode: "wave", url: "https://example.com/wave.png" }];
    controls.update({ text: "Original :wave:", files, emojis });
    let finish!: () => void;
    send.mockImplementation(() => new Promise<void>((resolve) => { finish = resolve; }));
    const sending = controls.send();
    // Type while the initial durable set is pending, before publication starts.
    controls.update({ text: "Next reply", files: [] });
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    expect(set.mock.calls.map(([value]) => value.text)).toEqual(["Original :wave:", "Original :wave:", "Next reply"]);
    expect(set.mock.invocationCallOrder.at(-1)).toBeGreaterThan(send.mock.invocationCallOrder[0]);
    finish();
    await sending;
    expect(controls.value.text).toBe("");
  });
});
