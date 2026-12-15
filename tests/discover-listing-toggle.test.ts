// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { BehaviorSubject } from "rxjs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConcordCommunity, ConcordInviteLink, InviteManagerStatus } from "@applesauce/concord";
import { buildInviteLink, newInviteToken } from "@applesauce/concord/helpers";
import type { NostrEvent } from "applesauce-core/helpers";
import { generateSecretKey, getPublicKey } from "nostr-tools";
import { buildListing, foldListings, type DiscoverListing } from "../src/helpers/discover";
import type { MyListingsState } from "../src/services/discover-listings";

const ME = getPublicKey(generateSecretKey());
const CID = "c".repeat(64);
const NOW = Math.floor(Date.now() / 1000);

const state = vi.hoisted(() => ({
  invites: undefined as unknown as {
    entries$: BehaviorSubject<ConcordInviteLink[]>;
    status$: BehaviorSubject<InviteManagerStatus>;
    event$: BehaviorSubject<{ unlocked: boolean } | undefined>;
    refresh: ReturnType<typeof vi.fn>;
    create: ReturnType<typeof vi.fn>;
    revoke: ReturnType<typeof vi.fn>;
  },
  listings: undefined as unknown as BehaviorSubject<MyListingsState>,
  unlistListings: vi.fn(),
}));

vi.mock("applesauce-react/hooks", async () => {
  const { useMemo, useSyncExternalStore } = await import("react");
  return {
    useActiveAccount: () => ({ pubkey: ME, signer: {} }),
    use$: function useObservable(source: BehaviorSubject<unknown> | (() => BehaviorSubject<unknown> | undefined) | undefined, deps: unknown[] = []) {
      // eslint-disable-next-line react-hooks/exhaustive-deps
      const stream = useMemo(() => typeof source === "function" ? source() : source, [typeof source === "function" ? undefined : source, ...deps]);
      return useSyncExternalStore(
        (notify) => { const sub = stream?.subscribe(notify); return () => sub?.unsubscribe(); },
        () => stream?.value,
      );
    },
  };
});
vi.mock("../src/hooks/use-concord", () => ({ useConcord: () => ({ invites: state.invites }) }));
vi.mock("../src/hooks/use-preview", () => ({ usePreview: () => undefined }));
vi.mock("../src/components/modals", async () => {
  const { createElement } = await import("react");
  return { Modal: ({ children }: { children: unknown }) => createElement("div", { role: "dialog" }, children as never) };
});
vi.mock("../src/components/invite-links", () => ({ plural: (n: number, unit: string) => `${n} ${unit}${n === 1 ? "" : "s"}` }));
vi.mock("../src/services/toasts", () => ({ toastError: vi.fn(), toastSuccess: vi.fn() }));
vi.mock("../src/services/invite-host", async () => {
  const { BehaviorSubject } = await import("rxjs");
  return {
    INVITE_HOST_PRESETS: [{ id: "accordion", label: "Accordion", base: "https://accordion.chat" }],
    inviteHost$: new BehaviorSubject("accordion"),
    inviteHostBase: () => "https://accordion.chat",
    rehostInviteUrl: (url: string) => url,
  };
});
vi.mock("../src/services/discover-listings", () => ({
  myListings$: () => state.listings,
  publishListing: vi.fn(),
  unlistListings: state.unlistListings,
  retryUnlist: vi.fn(),
}));

const { DiscoverListingToggle } = await import("../src/views/community-discover-listing");

function community({ owner = ME, perms = true } = {}): ConcordCommunity {
  return {
    material: { owner },
    can$: () => new BehaviorSubject(perms),
    dissolved$: new BehaviorSubject(false),
    epoch$: new BehaviorSubject(2),
  } as unknown as ConcordCommunity;
}

function invite(extra: Partial<ConcordInviteLink> = {}): ConcordInviteLink {
  const signerPubkey = getPublicKey(generateSecretKey());
  return {
    token: newInviteToken(), signerSk: "00", signerPubkey, communityId: CID,
    url: buildInviteLink("https://example.test", signerPubkey, newInviteToken(), ["wss://relay.test"]),
    createdAt: NOW - 100, epoch: 2, revoked: false, label: "Discover", ...extra,
  };
}

let e = 0;
const listingOf = (link: ConcordInviteLink): DiscoverListing[] => foldListings([
  { ...buildListing(link.url, NOW - 50)!, id: (++e).toString(16).padStart(64, "0"), pubkey: ME, sig: "00" } as NostrEvent,
]);

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  state.invites = {
    entries$: new BehaviorSubject<ConcordInviteLink[]>([]),
    status$: new BehaviorSubject<InviteManagerStatus>({}),
    event$: new BehaviorSubject<{ unlocked: boolean } | undefined>(undefined),
    refresh: vi.fn(() => new Promise<void>(() => {})),
    create: vi.fn(),
    revoke: vi.fn(),
  };
  state.listings = new BehaviorSubject<MyListingsState>({ listings: [], loading: false });
  state.unlistListings.mockReset();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

async function render(c = community()) {
  await act(async () => root.render(createElement(DiscoverListingToggle, { cid: CID, community: c, now: NOW })));
}
const toggle = () => host.querySelector<HTMLInputElement>("input[type=checkbox]")!;

describe("DiscoverListingToggle", () => {
  it("stays disabled until the Invite List read finishes", async () => {
    let finish!: () => void;
    state.invites.refresh.mockImplementation(() => new Promise<void>((resolve) => { finish = resolve; }));
    await render();
    expect(state.invites.refresh).toHaveBeenCalledTimes(1);
    expect(toggle().disabled).toBe(true);
    await act(async () => finish());
    expect(toggle().disabled).toBe(false);
  });

  it("is enabled at once with a decrypted list, and disabled while it is locked", async () => {
    state.invites.event$.next({ unlocked: false });
    await render();
    expect(toggle().disabled).toBe(true);
    expect(state.invites.refresh).not.toHaveBeenCalled();
    await act(async () => state.invites.event$.next({ unlocked: true }));
    expect(toggle().disabled).toBe(false);
  });

  it("stays disabled while the list can't be decrypted or loaded", async () => {
    state.invites.event$.next({ unlocked: true });
    state.invites.status$.next({ unlockError: { eventId: "e", error: new Error("no") } });
    await render();
    expect(toggle().disabled).toBe(true);
    await act(async () => state.invites.status$.next({ refreshError: new Error("offline") }));
    expect(toggle().disabled).toBe(true);
    await act(async () => state.invites.status$.next({}));
    expect(toggle().disabled).toBe(false);
  });

  it("stays disabled while your listings load", async () => {
    state.invites.event$.next({ unlocked: true });
    state.listings.next({ listings: [], loading: true });
    await render();
    expect(toggle().disabled).toBe(true);
  });

  it("lets anyone remove their listings of dead links, even without permission to list", async () => {
    const dead = invite({ revoked: true });
    const live = invite();
    const deadListing = listingOf(dead);
    state.invites.event$.next({ unlocked: true });
    state.invites.entries$.next([dead, live]);
    state.listings.next({ listings: [...deadListing, ...listingOf(live)], loading: false });
    state.unlistListings.mockResolvedValue({ event: {}, rejected: ["wss://slow.test/"] });
    await render(community({ owner: "f".repeat(64), perms: false }));

    expect(toggle().checked).toBe(true);
    const button = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("Remove old listings"))!;
    expect(button).toBeDefined();
    await act(async () => button.click());
    expect(state.unlistListings).toHaveBeenCalledWith({}, ME, [deadListing[0].event.id]);
    // A relay that refused the deletion is reported with a retry.
    expect(host.textContent).toContain("Still listed on 1 relay");
    expect([...host.querySelectorAll("button")].some((b) => b.textContent === "Retry")).toBe(true);
  });

  it("offers no cleanup when every listing is live", async () => {
    const live = invite();
    state.invites.event$.next({ unlocked: true });
    state.invites.entries$.next([live]);
    state.listings.next({ listings: listingOf(live), loading: false });
    await render();
    expect(host.textContent).not.toContain("Remove old listings");
  });
});
