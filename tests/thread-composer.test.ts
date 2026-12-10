import type { ReactElement, ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ConcordChannelDraft, Drafts } from "@applesauce/concord";

const progress = { onUploadProgress: expect.any(Function) };

const state = vi.hoisted(() => ({
  value: { text: "Hello :wave:", files: [] } as Drafts.ConcordMessageDraft,
  update: vi.fn(),
  send: vi.fn().mockResolvedValue(undefined),
  readiness: { ready: true } as { ready: boolean; reason?: string },
}));
vi.mock("react", () => ({
  useEffect: vi.fn(),
  useRef: () => ({ current: null }),
  useState: (initial: unknown) => [initial, vi.fn()],
}));
vi.mock("../src/hooks/use-channel-draft", () => ({
  useChannelDraft: () => ({ ...state, ready: true, error: "" }),
}));
vi.mock("../src/components/User", () => ({ UserName: () => null }));
vi.mock("../src/hooks/use-write-readiness", () => ({
  useWriteReadiness: () => state.readiness,
  writeRefused: (r?: { ready: boolean; reason?: string }) => r?.ready === false && (r.reason === "denied" || r.reason === "unavailable"),
  writeReasonText: (reason: string) => reason,
  sendErrorText: () => undefined,
}));
vi.mock("../src/components/EmojiPicker", () => ({ EmojiPicker: () => null }));
vi.mock("../src/components/MessageEditor", () => ({ MessageEditor: () => null }));

import { ThreadComposer } from "../src/views/channel/ThreadComposer";

function findSend(node: ReactNode): (() => Promise<void>) | undefined {
  if (!node || typeof node !== "object" || !("props" in node)) return;
  const element = node as ReactElement<{ title?: string; onClick?: () => Promise<void>; children?: ReactNode }>;
  if (element.type === "button" && element.props.title === "Send") return element.props.onClick;
  const children = element.props.children;
  for (const child of Array.isArray(children) ? children : [children]) {
    const found = findSend(child);
    if (found) return found;
  }
}

type ButtonElement = ReactElement<{ title?: string; disabled?: boolean; onClick?: () => Promise<void>; children?: ReactNode }>;
function findButton(node: ReactNode, title: string): ButtonElement | undefined {
  if (!node || typeof node !== "object" || !("props" in node)) return;
  const element = node as ButtonElement;
  if (element.type === "button" && element.props.title === title) return element;
  const children = element.props.children;
  for (const child of Array.isArray(children) ? children : [children]) {
    const found = findButton(child, title);
    if (found) return found;
  }
}

describe("thread composer SDK routing", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.update.mockReset();
    state.value = { text: "Hello :wave:", files: [] };
    state.readiness = { ready: true };
  });

  it("sends replies, with or without files, through the SDK thread draft", async () => {
    const favorites = [{ shortcode: "wave", url: "https://example.com/wave.png" }];
    state.value = { text: "Hello :wave:", files: [new File(["image"], "image.png")] };
    const tree = ThreadComposer({
      channelId: "channel", draft: {} as ConcordChannelDraft, replyingTo: null, fullPage: false,
      favorites, onClear: vi.fn(),
    });
    const send = findSend(tree);
    expect(send).toBeTypeOf("function");
    await send!();
    expect(state.update).toHaveBeenCalledWith({ emojis: favorites });
    expect(state.send).toHaveBeenCalledWith(progress);
  });

  it.each([false, true])("retains a restored draft's removed favorite on retry (attachments: %s)", async (attachments) => {
    const retained = { shortcode: "wave", url: "https://example.com/removed-wave.png" };
    const previous = { shortcode: "party", url: "https://example.com/old-party.png" };
    const current = { shortcode: "party", url: "https://example.com/current-party.png" };
    const files = attachments ? [new File(["image"], "image.png")] : [];
    state.value = { text: "Retry :wave: :party:", files, emojis: [retained, previous] };
    state.update.mockImplementation((change: Partial<Drafts.ConcordMessageDraft>) => {
      state.value = { ...state.value, ...change };
    });
    const tree = ThreadComposer({
      channelId: "channel", draft: {} as ConcordChannelDraft, replyingTo: null, fullPage: false,
      favorites: [current], onClear: vi.fn(),
    });
    await findSend(tree)!();
    expect(state.value.emojis).toEqual([current, retained]);
    expect(state.send).toHaveBeenCalledWith(progress);
  });

  it("waits for the channel's reply readiness before sending", async () => {
    state.readiness = { ready: false, reason: "writer-key" };
    const tree = ThreadComposer({
      channelId: "channel", draft: {} as ConcordChannelDraft, replyingTo: null, fullPage: false,
      favorites: [], onClear: vi.fn(),
    });
    const button = findButton(tree, "writer-key");
    expect(button?.props.disabled).toBe(true);
    await button!.props.onClick!();
    expect(state.send).not.toHaveBeenCalled();
  });

  it("replaces the composer with a notice when replies are refused", () => {
    state.readiness = { ready: false, reason: "denied" };
    const tree = ThreadComposer({
      channelId: "channel", draft: {} as ConcordChannelDraft, replyingTo: null, fullPage: false,
      favorites: [], onClear: vi.fn(),
    }) as ReactElement<{ role?: string; children?: ReactNode }>;
    expect(tree.props.role).toBe("status");
    expect(tree.props.children).toBe("denied");
  });
});
