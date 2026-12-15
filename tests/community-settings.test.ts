import { beforeEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { BehaviorSubject, combineLatest, firstValueFrom, map, of } from "rxjs";
import type { Observable } from "rxjs";
import { PERM } from "@applesauce/concord";
import type { ConcordCommunity, ConcordInviteLink, Role } from "@applesauce/concord";
import { canChangeMemberRole$, channelMemberPermissions$ } from "../src/helpers/role-grant-permission";

const context = vi.hoisted(() => ({ client: undefined as unknown, community: undefined as unknown, owner: false, imageReason: undefined as string | undefined }));
vi.mock("../src/hooks/use-community", () => ({ useCommunity: () => context.community }));
vi.mock("../src/hooks/use-concord", () => ({ useConcord: () => context.client }));
vi.mock("../src/hooks/use-dev-mode", () => ({ useDevMode: () => true }));
vi.mock("../src/hooks/useDecryptedImage", () => ({
  useDecryptedImage: () => null,
  useCommunityImage: () => ({ src: null, reason: context.imageReason }),
}));
vi.mock("../src/hooks/use-user-search", () => ({
  useCommunityUserSearch: () => ({ search: () => [], version: 0 }),
  useCommunityUserNames: () => new Map(),
}));
vi.mock("../src/services/read-state", () => ({ clearCommunityReadState: vi.fn() }));
vi.mock("../src/chat/useUnread", () => ({ useCommunityUnread: () => undefined }));
vi.mock("../src/hooks/use-channel-roster", () => ({ useChannelRoster: () => ({ fold: { present: [], claims: new Map() }, roster: [] }) }));
vi.mock("../src/services/toasts", () => ({ toastError: vi.fn(), toastSuccess: vi.fn() }));
vi.mock("../src/components/User", () => ({ UserAvatar: () => null, UserName: () => "Member" }));
vi.mock("../src/components/modals", () => ({ ConfirmModal: () => null, Modal: ({ children }: { children: unknown }) => children }));
vi.mock("../src/services/user-search", () => ({ userIndexFor: () => ({ list: () => [] }) }));
vi.mock("../src/components/dev/CommunityDebug", () => ({ CommunityDebugPage: () => null }));
vi.mock("../src/nostr", () => ({ pool: { relay: () => ({
  information$: of(undefined), icon$: of(undefined), connected$: of(false),
}) } }));
vi.mock("../src/services/invite-host", () => ({
  INVITE_HOST_PRESETS: [{ id: "this", label: "This app" }],
  inviteHost$: of("this"),
  inviteHostBase: () => "https://example.com",
  rehostInviteUrl: (url: string) => url,
  setInviteHost: vi.fn(),
}));
vi.mock("react-router", () => ({ useNavigate: () => vi.fn() }));
vi.mock("../src/services/discover-listings", () => ({
  myListings$: () => of({ listings: [], loading: false }),
  publishListing: vi.fn(),
  unlistListings: vi.fn(),
}));
vi.mock("applesauce-react/hooks", () => ({
  useActiveAccount: () => ({ pubkey: context.owner ? "owner" : "viewer" }),
  // Server rendering does not run effects; synchronously read the mocked SDK streams.
  use$: (input?: Observable<unknown> | (() => Observable<unknown> | undefined)) => {
    const source = typeof input === "function" ? input() : input;
    let value: unknown;
    source?.subscribe((next) => { value = next; }).unsubscribe();
    return value;
  },
}));

import { CommunitySettingsView } from "../src/views/community-settings";
import { MemberDetail } from "../src/views/community-members";
import { ChannelAccess } from "../src/views/channel-settings/ChannelAccess";

function role(id: string, position: number, channel = false): Role {
  return {
    role_id: id, name: id, position, permissions: PERM.MANAGE_METADATA.toString(), color: 0,
    scope: channel ? { kind: "channel", channel_id: "private" } : { kind: "server" },
  };
}

function fixture() {
  const permissions = new BehaviorSubject(0n);
  const rank = new BehaviorSubject(10);
  const targets = new BehaviorSubject(new Set(["junior"]));
  const roles = new BehaviorSubject([role("senior-role", 5), role("junior-role", 20), role("channel-role", 30, true)]);
  const grants = new BehaviorSubject(new Map([["junior", ["channel-role"]], ["senior", ["senior-role"]]]));
  const channels = new BehaviorSubject([{ channel_id: "private", name: "Private", private: true, accessible: true }]);
  const dissolved = new BehaviorSubject(false);
  const rolesV2 = new BehaviorSubject(false);
  const view = new BehaviorSubject({ material: { control_pk: "control" } as { control_pk?: string }, state: { channels: [{}] } });
  const community = {
    view$: view, rolesV2$: rolesV2, authoritative$: of(true), epoch$: of(3),
    material: { name: "Community", owner: "owner", relays: ["wss://example.com"] },
    metadata$: of({ name: "Community", description: "Read-only description", message_expiration: 3600 }),
    roles$: roles, grants$: grants, channelViews$: channels,
    members$: of(new Set(["owner", "viewer", "junior", "senior", "outsider"])),
    banlist$: of(new Set(["banned"])), dissolved$: dissolved,
    state$: of({ material: {} }),
    can$: (perm: bigint, position = 0xffffffff) => combineLatest([permissions, rank]).pipe(
      map(([bits, currentRank]) => (bits & perm) !== 0n && currentRank < position),
    ),
    inviteLinks$: of(new Set(["signer-mine", "signer-other"])),
    inviteRefreshStatus$: of({ failures: [] }),
    canModerate$: (member: string, perm: bigint) => combineLatest([permissions, targets]).pipe(
      map(([bits, currentTargets]) => (bits & perm) !== 0n && currentTargets.has(member)),
    ),
  } as unknown as ConcordCommunity;
  return { community, permissions, rank, targets, roles, grants, channels, dissolved, rolesV2, view };
}

function invite(token: string, extra: Partial<ConcordInviteLink> = {}): ConcordInviteLink {
  return {
    token, signerSk: "sk", signerPubkey: `signer-${token}`, communityId: "community",
    url: `https://example.com/invite/naddr#${token}`, createdAt: 1_700_000_000, revoked: false, ...extra,
  };
}

function clientFixture() {
  const entries = new BehaviorSubject<ConcordInviteLink[]>([]);
  const client = {
    leave: vi.fn(),
    invites: {
      entries$: entries, live$: entries.pipe(map((list) => list.filter((i) => !i.revoked))),
      status$: of({}), dirty$: of(false), event$: of(undefined),
      unlock: vi.fn(), refresh: vi.fn(), save: vi.fn(), revoke: vi.fn(), create: vi.fn(),
    },
  };
  return { client, entries };
}

let state: ReturnType<typeof fixture>;
let invites: ReturnType<typeof clientFixture>;
beforeEach(() => {
  state = fixture();
  invites = clientFixture();
  context.client = invites.client;
  context.community = state.community;
  context.owner = false;
  context.imageReason = undefined;
});

function renderMember(member: string) {
  return renderToStaticMarkup(createElement(MemberDetail, { cid: "community", member, onClose: vi.fn() }));
}

function renderAccess(accessible = true) {
  return renderToStaticMarkup(createElement(ChannelAccess, {
    cid: "community", rolesV2: false, canManage: true,
    channel: { channel_id: "private", name: "Private", private: true, accessible, view: "chat" },
  }));
}

function render(page: string, sub?: string) {
  return renderToStaticMarkup(createElement(CommunitySettingsView, {
    cid: "community", page, sub, mobileNav: null, onSelectPage: vi.fn(), onClose: vi.fn(),
  }));
}

describe("community settings visibility", () => {
  it("explains legacy SVG rejection and custom server download policy", () => {
    state.permissions.next(PERM.MANAGE_METADATA);
    context.imageReason = "unsupported-type";
    expect(render("overview")).toContain("including legacy SVG");
    expect(render("overview")).toContain('accept="image/png,image/jpeg,image/gif,image/webp"');
    context.imageReason = "download-failed";
    expect(render("overview")).toContain("Check the media server connection");
  });

  it("renders overview metadata and expiration read-only without metadata permission", () => {
    const html = render("overview");
    expect(html).toContain("Read-only description");
    expect(html).toContain("1 hour");
    expect(html).toContain("Leave community");
    expect(html).not.toMatch(/<input|<textarea|<select|Save changes|Dissolve community/);
  });

  it("shows metadata controls for a delegated manager, not just the owner", () => {
    state.permissions.next(PERM.MANAGE_METADATA);
    const html = render("overview");
    expect(html).toContain("<textarea");
    expect(html).toContain("Save changes");
    expect(html).toContain('aria-label="Message expiration"');
    expect(html).not.toContain("Dissolve community");
  });

  it("lists roles in hierarchy order with holder counts", () => {
    const html = render("roles");
    expect(html).toContain("Owner");
    expect(html.indexOf("senior-role")).toBeLessThan(html.indexOf("junior-role"));
    expect(html).not.toMatch(/<input|Create role/);
  });

  it("shows senior roles as information rather than disabled editing forms", () => {
    state.permissions.next(PERM.MANAGE_ROLES);
    expect(render("roles")).toContain("Create role");
    const html = render("roles", "senior-role");
    expect(html).toContain("Manage community");
    expect(html).not.toMatch(/<input|Save changes|Delete role|Add members/);
  });

  it("hides all role mutation forms without Manage Roles", () => {
    const html = render("roles", "junior-role");
    expect(html).not.toMatch(/<input|Create role|Save changes|Delete role|Add members/);
  });

  it("shows permission switches for a manageable role, saving only once changed", () => {
    state.roles.next([role("junior-role", 20)]);
    state.permissions.next(PERM.MANAGE_ROLES);
    const html = render("roles", "junior-role");
    expect(html).toContain('class="toggle toggle-primary"');
    expect(html).not.toContain("Save changes");
  });

  it("keeps members, channels, network and advanced read-only without permission", () => {
    expect(render("members")).not.toMatch(/>Kick<|>Ban<|>Unban</);
    expect(renderMember("junior")).not.toMatch(/>Kick<|>Ban<|>Unban<|>Time out<|<input|<select/);
    expect(render("channels")).not.toMatch(/<select|>Remove<|Delete<\/button/);
    expect(render("network")).not.toMatch(/<input|Save changes|title="Remove"/);
    expect(render("advanced")).not.toContain(">Rotate epoch</button>");
  });

  it("shows network and advanced mutations only with their respective permissions", () => {
    state.permissions.next(PERM.MANAGE_METADATA);
    expect(render("network")).toContain("<input");
    expect(render("advanced")).not.toContain(">Rotate epoch</button>");
    state.permissions.next(PERM.BAN);
    expect(render("network")).not.toContain("<input");
    expect(render("advanced")).toContain(">Rotate epoch</button>");
  });

  it("checks the banned member's rank before offering Unban", () => {
    state.permissions.next(PERM.BAN);
    expect(renderMember("banned")).not.toContain(">Unban</button>");
    state.targets.next(new Set(["banned"]));
    expect(renderMember("banned")).toContain(">Unban</button>");
  });

  it("does not offer a kick or role-stripping ban without Manage Roles", () => {
    state.permissions.next(PERM.KICK | PERM.BAN);
    const html = renderMember("junior");
    expect(html).not.toContain(">Kick</button>");
    expect(html).not.toContain(">Ban</button>");
    state.permissions.next(PERM.KICK | PERM.BAN | PERM.MANAGE_ROLES);
    expect(renderMember("junior")).toContain(">Kick</button>");
    expect(renderMember("junior")).toContain(">Ban</button>");
  });

  it("lists members with their roles and standing on the overview", () => {
    const html = render("members");
    expect(html).toContain("All members — 5");
    expect(html).toContain("senior-role");
    expect(html).not.toContain("channel-role"); // channel access roles aren't community roles
  });

  it("offers timeouts and nicknames only with their permissions", () => {
    expect(renderMember("junior")).not.toMatch(/>Time out<\/button>|Community-specific display name/);
    state.permissions.next(PERM.MODERATE_MEMBERS | PERM.MANAGE_NICKNAMES);
    const html = renderMember("junior");
    expect(html).toContain(">Time out</button>");
    expect(html).toContain("Community-specific display name");
    expect(renderMember("senior")).not.toMatch(/>Time out<\/button>|Community-specific display name/);
  });

  it("shows members without Manage Channels a read-only channel dashboard", () => {
    const html = render("channels");
    expect(html).toContain("Private");
    expect(html).toContain("Pick one to jump in");
    expect(html).not.toMatch(/New channel|Move .* up/);
  });

  it("shows the channel manager with Manage Channels", () => {
    state.permissions.next(PERM.MANAGE_CHANNELS);
    const html = render("channels");
    expect(html).toContain("New channel");
    expect(html).toContain("Move Private up");
    expect(html).not.toContain("New category"); // categories need Roles v2
  });

  it("does not show removal of senior members or self in private channels", () => {
    state.permissions.next(PERM.MANAGE_CHANNELS | PERM.MANAGE_ROLES);
    const html = renderAccess();
    expect((html.match(/>Remove<\/button>/g) ?? []).length).toBe(1);
    expect(html).not.toContain("Add someone"); // outsiders cannot receive a Role Grant
  });

  it("does not show membership controls for channels without a held key", () => {
    state.permissions.next(PERM.MANAGE_CHANNELS | PERM.MANAGE_ROLES);
    state.channels.next([{ channel_id: "private", name: "Private", private: true, accessible: false }]);
    expect(renderAccess(false)).not.toMatch(/Add someone|>Remove<\/button>/);
  });

  it("offers only eligible members when adding to a private channel", async () => {
    state.permissions.next(PERM.MANAGE_CHANNELS | PERM.MANAGE_ROLES);
    state.targets.next(new Set(["junior", "outsider"]));
    expect(renderAccess()).toContain("Add someone");
    const { add } = await firstValueFrom(channelMemberPermissions$(state.community, "private"));
    expect(add.has("outsider")).toBe(true);
    expect(add.has("senior")).toBe(false);
    expect(add.has("viewer")).toBe(false);
  });

  it("hides mutations in dissolved communities, even for the owner", () => {
    context.owner = true;
    state.permissions.next(Object.values(PERM).reduce((a, b) => a | b, 0n));
    state.dissolved.next(true);
    expect(renderMember("junior")).not.toMatch(/<input|<select|>Kick<|>Ban<|>Unban<|>Time out</);
    for (const page of ["overview", "roles", "channels", "network", "advanced"]) {
      expect(render(page)).not.toMatch(/<input|<textarea|<select|Save changes|Dissolve community|>Unban<|>Remove<|>Rotate epoch<\/button>/);
    }
  });
});

describe("community upgrades", () => {
  const legacyControl = () => state.view.next({ material: {}, state: { channels: [{}] } });

  it("shows no upgrades on an upgraded community", () => {
    context.owner = true;
    state.permissions.next(PERM.BAN);
    state.rolesV2.next(true);
    expect(render("advanced")).not.toContain("Upgrades");
  });

  it("offers Roles v2 only to the owner", () => {
    expect(render("advanced")).not.toContain("Roles v2");
    context.owner = true;
    expect(render("advanced")).toContain("Roles v2");
  });

  it("offers the control split to Refounders on legacy material", () => {
    legacyControl();
    expect(render("advanced")).not.toContain("Staff-only control key");
    state.permissions.next(PERM.BAN);
    expect(render("advanced")).toContain("Staff-only control key");
  });

  it("hides upgrades in dissolved communities", () => {
    context.owner = true;
    state.permissions.next(PERM.BAN);
    state.rolesV2.next(false);
    legacyControl();
    state.dissolved.next(true);
    expect(render("advanced")).not.toContain("Upgrades");
  });

  it("shows the community ID on Advanced, not Overview", () => {
    expect(render("advanced")).toContain(">community</div>");
    expect(render("overview")).not.toContain("Community ID");
  });
});

describe("invite link settings", () => {
  it("hides the Invites page from members who cannot create links and hold none", () => {
    expect(render("overview")).not.toContain(">Invites<");
    expect(render("invites")).not.toContain("Invite links");
  });

  it("lists own links with counts, exception badges and the community's public state", () => {
    state.permissions.next(PERM.CREATE_INVITE);
    invites.entries.next([
      invite("mine", { label: "Reddit", channels: ["private"] }),
      invite("lost", { label: "Unregistered" }),
      invite("old", { label: "Old", expiresAt: 1_000 }),
      invite("gone", { label: "Gone", revoked: true }),
      invite("elsewhere", { communityId: "another" }),
    ]);
    const html = render("invites");
    expect(html).toContain(">Invites<");
    expect(html).toContain("New invite");
    expect(html).toContain("Reddit");
    expect(html).toContain("Includes Private");
    expect(html).toContain("Not registered");
    expect(html).toContain("Public community.");
    expect(html).toContain("1 link by other members");
    expect(html).toContain("Clean up 1 expired link");
    // The default Active tab leaves expired and revoked links out of the list.
    expect(html).not.toContain(">Old<");
    expect(html).not.toContain(">Gone<");
    expect(html).not.toContain("Expires soon");
    // Rows stay a single full-size control; per-link actions live in the detail dialog.
    expect(html.slice(html.indexOf("Invite links"))).not.toMatch(/btn-xs|btn-sm|checkbox-sm|select-sm|input-sm|tabs-sm/);
  });

  it("keeps own links listed without Create Invites, but offers no minting", () => {
    invites.entries.next([invite("mine", { label: "Reddit" })]);
    const html = render("invites");
    expect(html).toContain(">Invites<");
    expect(html).toContain("Reddit");
    expect(html).toContain("Copy link");
    expect(html).not.toContain("New invite");
  });

  it("offers Listed in Discover to the owner and to MANAGE_ROLES holders with Create Invites only", () => {
    state.permissions.next(PERM.CREATE_INVITE);
    expect(render("invites")).not.toContain("Listed in Discover");
    state.permissions.next(PERM.CREATE_INVITE | PERM.MANAGE_ROLES);
    expect(render("invites")).toContain("Listed in Discover");
    state.dissolved.next(true);
    expect(render("invites")).not.toContain("Listed in Discover");
    state.dissolved.next(false);
    state.permissions.next(PERM.CREATE_INVITE);
    context.owner = true;
    expect(render("invites")).toContain("Listed in Discover");
  });
});

describe("Role Grant eligibility", () => {
  it("requires both target moderation and the changed role's rank", async () => {
    state.permissions.next(PERM.MANAGE_ROLES);
    expect(await firstValueFrom(canChangeMemberRole$(state.community, "senior", "channel-role"))).toBe(false);
    expect(await firstValueFrom(canChangeMemberRole$(state.community, "junior", "senior-role"))).toBe(false);
    expect(await firstValueFrom(canChangeMemberRole$(state.community, "junior", "junior-role"))).toBe(true);
  });

  it("rejects a grant that retains an unsupported or senior role", async () => {
    state.permissions.next(PERM.MANAGE_ROLES);
    state.grants.next(new Map([["junior", ["senior-role"]]]));
    expect(await firstValueFrom(canChangeMemberRole$(state.community, "junior", "junior-role"))).toBe(false);
    state.grants.next(new Map([["junior", ["unknown-role"]]]));
    expect(await firstValueFrom(canChangeMemberRole$(state.community, "junior", "junior-role"))).toBe(false);
  });

  it("updates eligibility when grants or dissolution change", () => {
    state.permissions.next(PERM.MANAGE_ROLES);
    const values: boolean[] = [];
    const sub = canChangeMemberRole$(state.community, "junior", "junior-role").subscribe((value) => values.push(value));
    state.grants.next(new Map([["junior", ["senior-role"]]]));
    state.grants.next(new Map());
    state.dissolved.next(true);
    expect(values).toEqual([true, false, true, false]);
    sub.unsubscribe();
  });

  it("requires Manage Roles as well as Manage Channels when updating the roster", async () => {
    state.permissions.next(PERM.MANAGE_CHANNELS);
    const allowed = await firstValueFrom(channelMemberPermissions$(state.community, "private"));
    expect(allowed.add.size).toBe(0);
    expect(allowed.remove.size).toBe(0);
  });

  it("reacts to permission revocation and role rank changes", () => {
    state.permissions.next(PERM.MANAGE_ROLES);
    const values: boolean[] = [];
    const sub = canChangeMemberRole$(state.community, "junior", "junior-role").subscribe((value) => values.push(value));
    state.permissions.next(0n);
    state.permissions.next(PERM.MANAGE_ROLES);
    state.rank.next(25);
    expect(values).toEqual([true, false, true, false]);
    sub.unsubscribe();
  });
});
