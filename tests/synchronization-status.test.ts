import type { ConcordCommunityStatus, ConcordDiagnostic, ConcordPrivateChannelStatus } from "@applesauce/concord";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { BehaviorSubject, of, Subject } from "rxjs";
import type { Observable } from "rxjs";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("applesauce-react/hooks", () => ({
  use$: (source: Observable<unknown> | (() => Observable<unknown> | undefined) | undefined) => {
    let value: unknown;
    const subscription = (typeof source === "function" ? source() : source)?.subscribe((next) => { value = next; });
    subscription?.unsubscribe();
    return value;
  },
}));
vi.mock("../src/hooks/use-concord", () => ({ useConcord: () => client }));
vi.mock("../src/hooks/use-community", () => ({ useCommunity: () => community }));
vi.mock("../src/nostr", () => ({ pool: { status$: of({}) } }));
vi.mock("../src/services/concord-automation", () => ({
  activeConcordAutomation: { historySync: "background", watchDirectInvites: true },
}));
vi.mock("../src/services/concord", () => ({
  concordState$: of({ syncing: false }), syncCommunityKeys: vi.fn(),
}));
vi.mock("../src/services/concord-sync-activity", () => ({
  syncActivity$: () => of({ events: [] }),
}));
vi.mock("../src/components/ServerInfo", () => ({ RelayInfo: () => null }));
vi.mock("../src/components/ConcordDataCoverage", () => ({ ConcordDataCoverage: () => null }));

import { SynchronizationView } from "../src/views/synchronization";

const status$ = new BehaviorSubject<ConcordCommunityStatus>({
  phase: "live", connected: true, epoch: 1,
});
const privateChannelStatus$ = new BehaviorSubject<ReadonlyMap<string, ConcordPrivateChannelStatus>>(new Map());
const diagnostics$ = new Subject<ConcordDiagnostic>();
const community = {
  material: { name: "Test community", channels: [{ id: "private", name: "Private room" }] },
  metadata$: of({ name: "Test community" }),
  channelViews$: of([{ channel_id: "private", name: "Private room", private: true, accessible: true }]),
  status$, privateChannelStatus$, relays$: of([]), syncCoverage$: of(new Map()), diagnostics$,
};
const client = {
  status$: of({ phase: "ready", communities: 1, live: 1 }),
  phase$: of("ready"),
  memberships$: of({ knowledge: "complete", pending: false, locked: false }),
  communityListDirty$: of(false),
  communities$: of([{ material: { community_id: "community" } }]),
  directInvites$: of({ invites: [] }),
  giftWrapReceiver: { lifecycle$: of("running"), readRelays$: of([]) },
  diagnostics$,
};
const html = (page = "community") =>
  renderToStaticMarkup(createElement(SynchronizationView, { page, mobileNav: null, onSelectPage: () => {} }));

beforeEach(() => {
  status$.next({ phase: "live", connected: true, epoch: 1 });
  privateChannelStatus$.next(new Map());
});

describe("synchronization current error states", () => {
  it("shows only the current community failure and clears it on recovery", () => {
    status$.next({ phase: "error", connected: true, epoch: 1, error: "current sync failure" });
    expect(html()).toContain("current sync failure");
    status$.next({ phase: "error", connected: true, epoch: 1, error: "replacement failure" });
    expect(html()).toContain("replacement failure");
    expect(html()).not.toContain("current sync failure");
    status$.next({ phase: "live", connected: true, epoch: 1 });
    expect(html()).not.toContain("replacement failure");
    expect(html()).not.toContain('role="alert"');
  });

  it("keeps private-channel failures beside that channel, independent of community readiness", () => {
    privateChannelStatus$.next(new Map([["private", {
      phase: "error", connected: true, epoch: 1, error: "private read failed",
    }]]));
    const output = html();
    // The channel detail stays in its tab; the page header still reports the failure beside a live community.
    expect(output).toContain("1 private failed");
    expect(output).toContain("Live");
    expect(output).not.toContain('role="alert"');
    privateChannelStatus$.next(new Map([["private", { phase: "live", connected: true, epoch: 1 }]]));
    expect(html()).not.toContain("private failed");
    expect(html()).toContain("1/1 private live");
  });

  it("lists each community in the side navigation and falls back to the overview", () => {
    const output = html("unknown");
    expect(output).toContain("Overview");
    expect(output).toContain("Community list");
    expect(output).toContain("Test community");
    expect(output).toContain("Direct invites");
  });

  it("never turns diagnostic events into a user-facing error history or deletion claims", () => {
    diagnostics$.next({ stage: "storage-cleanup", error: new Error("authority envelope was not durable: rejected") });
    const output = html();
    expect(diagnostics$.observed).toBe(false);
    expect(output).not.toContain("authority envelope");
    expect(output).not.toContain("Issues");
    expect(output).not.toContain("local cleanup");
  });
});
