// @vitest-environment jsdom
import { act, createElement, useState, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => {
  const pubkey = "01".repeat(32);
  const material = {
    community_id: pubkey, owner: pubkey, owner_salt: pubkey, community_root: "ab".repeat(32),
    root_epoch: 0, channels: [], relays: [], name: "Example",
  };
  const entry = { community_id: pubkey, current: material, seed: material, added_at: 1 };
  const document = { entries: [entry], tombstones: [] };
  const memberships = { ...document, knowledge: "complete", locked: false, pending: false };
  const client = {
    memberships: () => memberships, memberships$: { value: memberships },
    communityListStatus$: { value: { knowledge: "complete", pending: false } },
    communityListDirty$: { value: false }, phase$: { value: "ready" }, communities$: { value: [] },
    getCommunity: () => undefined,
    communityListSync: {
      status: { knowledge: "complete", pending: false }, unreceived: [],
      fragments: {
        indexes: [0], count: 1, complete: true, document, documentAll: document,
        duplicateResidue: [], dormantResidue: [], residue: false,
        get: () => ({ index: 0, id: pubkey, created_at: 1, document: { ...document, frags: 1 } }),
        indexesFor: () => [0], strandedExtensionKeys: () => [],
      },
    },
  };
  return { account: { id: "account", pubkey }, enabled: true, client };
});

vi.mock("applesauce-react/hooks", () => ({
  useActiveAccount: () => fake.account,
  use$: (source: { value: unknown } | (() => { value: unknown })) => (typeof source === "function" ? source() : source)?.value,
}));
vi.mock("../src/nostr", () => ({
  accounts: { get active() { return fake.account; } },
  eventStore: { timeline: () => ({ value: [] }) },
}));
vi.mock("../src/services/concord", () => ({
  concordState$: { value: { client: fake.client, accountId: "account" } },
}));
vi.mock("../src/hooks/use-dev-mode", () => ({ useDevMode: () => fake.enabled }));
vi.mock("../src/services/dev-mode", () => ({ getDevMode: () => fake.enabled }));
vi.mock("../src/components/dev/debug-ui", () => ({
  Hex: ({ value }: { value: string }) => createElement("span", null, value),
  KV: ({ label, children }: { label: string; children: ReactNode }) => createElement("div", null, label, children),
  DebugSection: ({ title, children }: { title: string; children: ReactNode }) => createElement("section", null, title, children),
  DebugTabs: () => null,
}));
vi.mock("../src/components/modals", () => ({
  ConfirmModal: ({ title, body, onConfirm, onClose }: { title: string; body: ReactNode; onConfirm: () => Promise<void>; onClose: () => void }) => {
    const [error, setError] = useState("");
    return createElement("div", { role: "dialog" }, title, body, error,
      createElement("button", { onClick: onClose }, "Cancel"),
      createElement("button", { onClick: async () => {
        try { await onConfirm(); onClose(); }
        catch (error) { setError(String(error)); }
      } }, "Confirm"));
  },
}));

const { CommunityListDebugPage } = await import("../src/components/dev/CommunityListDebug");
let root: Root;
let container: HTMLDivElement;
let writeText: ReturnType<typeof vi.fn>;
const SECRET = "ab".repeat(32);
const button = (label: string) => [...container.querySelectorAll("button")].find((item) => item.textContent === label)!;
const click = async (element: HTMLElement) => { await act(async () => { element.click(); }); };

beforeEach(async () => {
  fake.enabled = true;
  fake.account = { id: "account", pubkey: "01".repeat(32) };
  writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => { root.render(createElement(CommunityListDebugPage)); });
});
afterEach(async () => {
  await act(async () => { root.unmount(); });
  container.remove();
  vi.unstubAllGlobals();
});

it("renders no private keys and copies a redacted report by default", async () => {
  expect(container.textContent).not.toContain(SECRET);
  await click(button("Copy redacted report"));
  expect(writeText).toHaveBeenCalledOnce();
  expect(writeText.mock.calls[0][0]).not.toContain(SECRET);
});

it("requires a warning acknowledgement on every sensitive copy and never previews the keys", async () => {
  await click(button("Copy with private keys…"));
  expect(container.textContent).toContain("AI services and agents may retain prompts");
  await click(button("Confirm"));
  expect(writeText).not.toHaveBeenCalled();
  await click(container.querySelector<HTMLInputElement>('input[type="checkbox"]')!);
  await click(button("Confirm"));
  expect(writeText.mock.calls[0][0]).toContain(SECRET);
  expect(container.textContent).not.toContain(SECRET);
  await click(button("Copy with private keys…"));
  expect(container.querySelector<HTMLInputElement>('input[type="checkbox"]')!.checked).toBe(false);
});

it("does not copy anything when the sensitive-copy warning is cancelled", async () => {
  await click(button("Copy with private keys…"));
  await click(button("Cancel"));
  expect(writeText).not.toHaveBeenCalled();
});

it("refuses a pending export after the active account changes", async () => {
  await click(button("Copy with private keys…"));
  await click(container.querySelector<HTMLInputElement>('input[type="checkbox"]')!);
  fake.account = { id: "other-account", pubkey: "02".repeat(32) };
  await click(button("Confirm"));
  expect(writeText).not.toHaveBeenCalled();
  expect(container.textContent).toContain("Account changed");
});

it("does not expose the inspector when developer mode is off", async () => {
  fake.enabled = false;
  await act(async () => { root.render(createElement(CommunityListDebugPage)); });
  expect(container.querySelector("button")).toBeNull();
});
