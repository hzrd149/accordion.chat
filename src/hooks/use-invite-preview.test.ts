// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Subject } from "rxjs";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { BundleState } from "../services/invite-bundles";

const resolveBundle = vi.fn((_link: string, _options?: { fresh?: boolean }) => new Subject<BundleState>());

vi.mock("../services/invite-bundles", () => ({ resolveBundle: (...args: Parameters<typeof resolveBundle>) => resolveBundle(...args) }));
vi.mock("@applesauce/concord/helpers", () => ({
  parseInviteLink: (link: string) => {
    if (!link.startsWith("link:")) throw new Error("bad link");
    return {};
  },
}));

const { useInvitePreview } = await import("./use-invite-preview");
type Preview = ReturnType<typeof useInvitePreview>;

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let preview: Preview | undefined;
function Probe({ link }: { link: string }) {
  preview = useInvitePreview(link);
  return null;
}
const render = (link: string) => act(() => root.render(createElement(Probe, { link })));
const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms).then(() => undefined));

beforeEach(() => {
  vi.useFakeTimers();
  resolveBundle.mockClear();
  root = createRoot(document.createElement("div"));
});
afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
});

describe("useInvitePreview", () => {
  it("debounces typing and always resolves fresh", async () => {
    await render("link:a");
    await advance(200);
    await render("link:ab");
    await advance(200);
    expect(resolveBundle).not.toHaveBeenCalled();
    await advance(100);
    expect(resolveBundle).toHaveBeenCalledTimes(1);
    expect(resolveBundle).toHaveBeenCalledWith("link:ab", { fresh: true });

    const states = resolveBundle.mock.results[0].value as Subject<BundleState>;
    await act(() => states.next({ status: "revoked" }));
    expect(preview).toEqual({ status: "error", error: "Invite not found or revoked." });
  });

  it("stays idle for input that does not parse", async () => {
    await render("partial");
    await advance(1000);
    expect(resolveBundle).not.toHaveBeenCalled();
    expect(preview).toEqual({ status: "idle" });
  });
});
