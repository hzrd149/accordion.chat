// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { BehaviorSubject, of } from "rxjs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  bundle: undefined as unknown,
  navigate: undefined as unknown as ReturnType<typeof vi.fn>,
  client: undefined as unknown as {
    communities$: { getValue(): unknown[]; next(value: unknown[]): void; subscribe: unknown };
    joinByLink: ReturnType<typeof vi.fn>;
    joinByBundle: ReturnType<typeof vi.fn>;
  },
  resolveOptions: undefined as unknown,
}));

vi.mock("react-router", () => ({ useNavigate: () => state.navigate }));
vi.mock("../src/hooks/use-concord", () => ({ useConcord: () => state.client }));
vi.mock("../src/services/invite-bundles", () => ({
  CARD_HINT_LIMIT: 3,
  resolveBundle: (_link: string, options: unknown) => {
    state.resolveOptions = options;
    return of(state.bundle);
  },
}));
vi.mock("../src/services/community-preview", () => ({ openPreview: () => "cid" }));
vi.mock("../src/services/signer-activity", () => ({
  nextSignerRequestId: () => 0,
  signerRequests$: { value: [] },
}));
vi.mock("../src/components/modals", () => ({
  describeJoinError: (error: unknown) => (error as Error).message,
}));
vi.mock("../src/components/User", () => ({ UserName: () => "Alice", UserAvatar: () => null }));

const { default: InviteCardView } = await import("../src/components/InviteCardView");

const LINK = "https://accordion.example/invite/naddr1xyz#token";
const ready = { status: "ready", expired: false, bundle: { community_id: "cid", name: "Bellows Club", description: "Squeeze" } };

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  state.navigate = vi.fn();
  state.client = {
    communities$: new BehaviorSubject<unknown[]>([]),
    joinByLink: vi.fn(async () => ({ communityId: "cid" })),
    joinByBundle: vi.fn(),
  };
  host = document.createElement("div");
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

const render = (key = "card") => act(async () => root.render(createElement(InviteCardView, { link: LINK, key })));
const button = (name: string) => [...host.querySelectorAll("button")].find((b) => b.textContent?.includes(name));

it("resolves with the card's relay hint cap and shows the failure states", async () => {
  for (const [status, label] of [["revoked", "Invite revoked"], ["missing", "Invite not found"], ["invalid", "Invalid invite"]]) {
    state.bundle = { status };
    await render(status);
    expect(host.textContent).toBe(label);
  }
  expect(state.resolveOptions).toEqual({ hintLimit: 3 });
  state.bundle = { status: "loading" };
  await render("loading");
  expect(host.querySelector("[aria-busy]")).not.toBeNull();
});

it("joins through the link and opens the joined community", async () => {
  state.bundle = ready;
  await render();
  expect(host.textContent).toContain("Bellows Club");
  await act(async () => button("Join")!.click());
  expect(state.client.joinByLink).toHaveBeenCalledWith(LINK);
  expect(state.client.joinByBundle).not.toHaveBeenCalled();
  expect(state.navigate).toHaveBeenCalledWith("/c/cid");
});

it("shows a join error on the card", async () => {
  state.bundle = ready;
  state.client.joinByLink.mockRejectedValueOnce(new Error("This invite was not found or has been revoked."));
  await render();
  await act(async () => button("Join")!.click());
  expect(host.querySelector('[role="alert"]')?.textContent).toBe("This invite was not found or has been revoked.");
  expect(state.navigate).not.toHaveBeenCalled();
});

it("offers Open instead of Preview and Join once joined", async () => {
  state.bundle = ready;
  state.client.communities$.next([{ material: { community_id: "cid" } }]);
  await render();
  expect(button("Join")).toBeUndefined();
  expect(button("Preview")).toBeUndefined();
  await act(async () => button("Open")!.click());
  expect(state.navigate).toHaveBeenCalledWith("/c/cid");
});

it("offers Preview, routed to the in-memory preview", async () => {
  state.bundle = ready;
  await render();
  await act(async () => button("Preview")!.click());
  expect(state.navigate).toHaveBeenCalledWith("/c/cid");
});
