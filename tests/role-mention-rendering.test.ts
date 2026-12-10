// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { BehaviorSubject } from "rxjs";
import type { ConcordCommunity, Role } from "@applesauce/concord";
import { expect, it, vi } from "vitest";
import { MessageContent } from "../src/components/MessageContent";

vi.mock("../src/components/User", () => ({ UserName: () => "Alice", UserAvatar: () => null }));
vi.mock("../src/hooks/use-attachment-sources", () => ({ useAttachmentSources: () => new Map() }));

const author = "c".repeat(64);
const role = (c: string, name: string, mentionable: boolean, color = 0) =>
  ({ role_id: c.repeat(64), name, rank: "m", permissions: "0", color, display: false, mentionable }) as Role;

it("tints valid role mentions and leaves the rest as plain text", async () => {
  const community = {
    standingRoles$: new BehaviorSubject([role("a", "Mods", true, 0x00ff00), role("b", "Quiet", false)]),
    banlist$: new BehaviorSubject(new Set<string>()),
    grants$: new BehaviorSubject(new Map()),
    admin: { hasPerm: () => false },
  } as unknown as ConcordCommunity;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(MessageContent, {
      text: "hey @Mods and @Quiet", attachments: [], community,
      mentionSource: { pubkey: author, tags: [["role", "a".repeat(64)], ["role", "b".repeat(64)]] },
    })));
    const chips = [...host.querySelectorAll("span[style]")];
    expect(chips.map((c) => c.textContent)).toEqual(["@Mods"]);
    expect((chips[0] as HTMLElement).style.color).toBe("rgb(0, 255, 0)");
    expect(host.textContent).toBe("hey @Mods and @Quiet");
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
