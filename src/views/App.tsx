import { Fragment, useCallback, useEffect, useMemo, useState } from "react";
import { Navigate, Route, Routes, useLocation, useMatch, useNavigate, useParams, useSearchParams } from "react-router";
import { AtSign, CheckCheck, Compass, Hash, Eye, Inbox, Loader2, Lock, LogIn, LogOut, Maximize2, Menu, MessageSquare, MessagesSquare, Pin, PinOff, Plus, Settings, UserPlus, Volume2, Wrench, X } from "lucide-react";
import { usePreview, usePreviewPins, usePreviews } from "../hooks/use-preview";
import { openPinnedPreview, pinPreview, unpinPreview } from "../services/preview-pins";
import type { PinResolution, PreviewPin } from "../services/preview-pins";
import { closePreview, joinPreview } from "../services/community-preview";
import type { CommunityPreview } from "../services/community-preview";
import { use$, useActiveAccount } from "applesauce-react/hooks";
import { logoutAccount, logouts$ } from "../services/logout";
import { ConcordBoundary } from "../components/ConcordBoundary";
import { ContextMenu, ContextMenuItem } from "../components/ContextMenu";
import { useContextMenu } from "../hooks/use-context-menu";
import { toastError } from "../services/toasts";
import { CallProvider } from "../components/voice/CallProvider";
import { useCall } from "../components/voice/call-context";
import { useConcord } from "../hooks/use-concord";
import { useChannelSyncing } from "../hooks/use-channel-syncing";
import { useCommunity } from "../hooks/use-community";
import { useCommunityUserNames } from "../hooks/use-user-search";
import { useInvites } from "../hooks/use-invites";
import { unreadLabel, useCommunityUnread } from "../chat/useUnread";
import type { ChannelUnread, ConcordCommunity } from "@applesauce/concord";
import { useMentions } from "../chat/useMentions";
import { Login } from "./Login";
import { CreateChannelModal, CreateCommunityModal, JoinModal, Modal, describeJoinError } from "../components/modals";
import { InviteModal } from "../components/invite-links";
import { NicknameModal } from "../components/NicknameModal";
import { colorFor, formatTime } from "../helpers/util";
import { defaultRoute } from "../helpers/route-defaults";
import { getLastChannel, setLastChannel } from "../services/last-channel";
import { compareRoles, isCommunityRole, roleColor } from "../helpers/roles";
import { UserAvatar, UserName } from "../components/User";
import { SettingsView } from "./settings";
import { DevView } from "./dev";
import { useDevMode } from "../hooks/use-dev-mode";
import { messagesEnabled$ } from "../services/messages";
import { InvitesView } from "./invites";
import { DiscoverView } from "./discover";
import { DmView } from "./dm";
import { ThemeToggle } from "../components/ThemeToggle";
import { SynchronizationView } from "./synchronization";
import { ClientStatusRailIndicator, CommunityStatusDot } from "../components/ClientStatus";
import { CommunitySettingsView } from "./community-settings";
import { useDecryptedImage } from "../hooks/useDecryptedImage";
import { MessageContent } from "../components/MessageContent";
import { type Emoji } from "../helpers/emoji";
import { useFavoriteEmojis } from "../hooks/use-favorite-emojis";
import { ensureBaseline, getThreadLastRead } from "../services/read-state";
import { threadHasNew, useParticipatedThreads } from "../chat/threads";
import { ThreadsView } from "./ThreadsView";
import { useReadState } from "../hooks/use-read-state";
import type { ChannelMetadata, ChannelView as ChannelViewMetadata, Role } from "@applesauce/concord";
import type { ChannelGroup } from "@applesauce/concord/helpers";
import { PERM } from "@applesauce/concord";
import { channelViewMode } from "@applesauce/concord/helpers";
import { distinctUntilChanged, map } from "rxjs";
import { ChannelView } from "./channel/ChannelView";
import { ThreadsPanel } from "./channel/ThreadsPanel";
import { useChannelRoster } from "../hooks/use-channel-roster";

export function App() {
  const account = useActiveAccount();
  const logout = use$(logouts$)?.[0];
  if (logout) return (
    <main className="flex min-h-dvh items-center justify-center bg-base-200 p-6">
      <section className="card w-full max-w-md space-y-4 bg-base-100 p-6 text-center">
        <h1 className="text-xl font-semibold">{logout.status === "busy" ? "Signing out…" : "Finish signing out"}</h1>
        {logout.status === "busy" ? (
          <p role="status" className="text-sm text-base-content/65">Removing local data. Your communities stay joined.</p>
        ) : (
          <>
            <p role="alert" className="text-sm text-error">{logout.error}</p>
            <button className="btn btn-primary" onClick={() => void logoutAccount(logout.pubkey)}>Retry cleanup</button>
          </>
        )}
      </section>
    </main>
  );
  if (!account) return <Login />;
  return (
    <ConcordBoundary>
        <CallProvider>
          <Routes>
            <Route path="/" element={<Shell />} />
            {/* Where a minted invite link points (CORD-05 §2:
                `<base>/invite/<naddr>#<token>`). Without this the catch-all below
                would bounce a shared link to "/" and silently drop the token. */}
            <Route path="/invite/:naddr" element={<Shell />} />
            <Route path="/dm" element={<Shell />} />
            <Route path="/dm/:peerPubkey" element={<Shell />} />
            <Route path="/sync" element={<Shell />} />
            <Route path="/sync/:page" element={<Shell />} />
            <Route path="/invites" element={<Shell />} />
            <Route path="/discover" element={<Shell />} />
            <Route path="/settings" element={<Shell />} />
            <Route path="/settings/:page" element={<Shell />} />
            <Route path="/dev" element={<Shell />} />
            <Route path="/dev/:page" element={<Shell />} />
            <Route path="/c/:cid" element={<Shell />} />
            <Route path="/c/:cid/settings" element={<Shell />} />
            <Route path="/c/:cid/settings/:page" element={<Shell />} />
            <Route path="/c/:cid/settings/:page/:sub" element={<Shell />} />
            <Route path="/c/:cid/mentions" element={<Shell />} />
            <Route path="/c/:cid/threads" element={<Shell />} />
            <Route path="/c/:cid/:channelId" element={<Shell />} />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
        </CallProvider>
    </ConcordBoundary>
  );
}

/** Overlay names carried in the `?modal=` query param. */
type ModalName = "create" | "join" | "channel" | "invite" | "addMenu";

// Stable empty fallbacks keep slice values at a constant identity before their
// folds emit, avoiding spurious memo/effect invalidation during hydration.
const NO_COMMUNITY_IDS: string[] = [];
const NO_CHANNELS: ChannelViewMetadata[] = [];
const NO_GROUPS: ChannelGroup<ChannelViewMetadata>[] = [];
const NO_MEMBERS: ReadonlySet<string> = new Set();
const NO_ROLES: Role[] = [];
const NO_GRANTS: ReadonlyMap<string, string[]> = new Map();

function sameStrings(a: string[], b: string[]) {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

function Shell() {
  const client = useConcord();
  const account = useActiveAccount();
  const pubkey = account?.pubkey ?? "";
  // The manager's list contains aggregate CommunityState objects. Project it to
  // stable ids here so a chat/control fold inside one community does not
  // re-render the entire application shell and every community rail item.
  const communityIds =
    use$(() => client.communities$.pipe(map((states) => states.map((state) => state.material.community_id)), distinctUntilChanged(sameStrings)), [client]) ??
    NO_COMMUNITY_IDS;
  const previews = usePreviews();
  const { pins, resolution: pinResolution } = usePreviewPins();
  // Saved memberships are usable before relay-list reconciliation; until then an
  // empty list does not mean the user has no communities.
  const restored = use$(client.restored$) ?? false;
  const navigate = useNavigate();
  const { cid: cidParam, channelId: channelParam } = useParams();
  const [searchParams, setSearchParams] = useSearchParams();

  // All navigation state lives in the URL: community/channel in the path,
  // transient modal overlays in the query string.
  const selectedCid = cidParam ?? null;
  const selectedChannel = channelParam ?? null;
  const modal = searchParams.get("modal") as ModalName | null;
  // Settings, community settings, and Direct Invites (CORD-05 §6) are their own
  // routes rendered in the main area (the community rail stays put), not
  // full-screen overlays.
  const { pathname } = useLocation();
  const syncMatch = useMatch("/sync/:page");
  const onSync = pathname === "/sync" || Boolean(syncMatch);
  const syncPage = syncMatch?.params.page ?? "overview";
  const onInvites = pathname === "/invites";
  const onDiscover = pathname === "/discover";
  const dmRootMatch = useMatch("/dm");
  const dmPeerMatch = useMatch("/dm/:peerPubkey");
  const onDm = Boolean(dmRootMatch || dmPeerMatch);
  // A followed invite link. The unlock token rides the URL *fragment*, which no
  // router param carries, so hand the join flow the whole href rather than the
  // :naddr — the bundle is useless without the token.
  const inviteMatch = useMatch("/invite/:naddr");
  const settingsMatch = useMatch("/settings/:page");
  const settingsRootMatch = useMatch("/settings");
  const onSettings = Boolean(settingsMatch || settingsRootMatch);
  const settingsPage = settingsMatch?.params.page ?? "profile";
  const adminMatch = useMatch("/c/:cid/settings/:page");
  const adminSubMatch = useMatch("/c/:cid/settings/:page/:sub");
  const adminRootMatch = useMatch("/c/:cid/settings");
  const onCommunitySettings = Boolean(adminMatch || adminSubMatch || adminRootMatch);
  const communitySettingsPage = (adminMatch ?? adminSubMatch)?.params.page ?? "overview";
  const communitySettingsSub = adminSubMatch?.params.sub;
  const mentionsMatch = useMatch("/c/:cid/mentions");
  const onMentions = Boolean(mentionsMatch);
  const onThreads = Boolean(useMatch("/c/:cid/threads"));
  const devMode = useDevMode();
  const devMatch = useMatch("/dev/:page");
  const devRootMatch = useMatch("/dev");
  const onDev = Boolean(devMatch || devRootMatch);
  const devPage = devMatch?.params.page ?? "crypto-history";
  const { count: inviteCount } = useInvites();
  const dmEnabled = use$(messagesEnabled$);

  function setParam(key: string, value: string | null) {
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (value === null) next.delete(key);
        else next.set(key, value);
        return next;
      },
      { replace: true },
    );
  }
  const setModal = (m: ModalName | null) => setParam("modal", m);

  // Mobile off-canvas drawers (ignored by CSS above the tablet breakpoint).
  const [navOpen, setNavOpen] = useState(false);
  // The right-hand side panel: opened with either the member roster or the
  // channel's threads, closed via its own close button (or the mobile toggle).
  type PanelMode = null | "members" | "threads" | "pins";
  const [panelMode, setPanelMode] = useState<PanelMode>(null);
  const [threadRootId, setThreadRootId] = useState<string | null>(null);
  const closeDrawers = () => {
    setNavOpen(false);
    setPanelMode(null);
  };

  const toggleMembers = () => {
    setPanelMode((prev) => (prev === "members" ? null : "members"));
    setThreadRootId(null);
  };
  const toggleThreads = () => {
    setPanelMode((prev) => (prev === "threads" ? null : "threads"));
    setThreadRootId(null);
  };
  const togglePins = () => {
    setPanelMode((prev) => (prev === "pins" ? null : "pins"));
    setThreadRootId(null);
  };
  const openThread = useCallback((id: string) => {
    setThreadRootId(id);
    setPanelMode("threads");
  }, [setThreadRootId, setPanelMode]);
  // `?thread=<root id>` opens a chat thread in the side panel (the Threads view links
  // here); the parameter is consumed so closing the panel doesn't reopen it.
  const threadParam = searchParams.get("thread");
  useEffect(() => {
    if (!threadParam) return;
    openThread(threadParam);
    setParam("thread", null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [threadParam, openThread]);

  // Reset the active thread when the channel (or community) changes — a root
  // id from the old channel won't resolve in the new one. Keep the panel itself
  // open so a members/threads view survives navigation.
  const [prevChannel, setPrevChannel] = useState(selectedChannel);
  const [prevCid, setPrevCid] = useState(selectedCid);
  if (selectedChannel !== prevChannel || selectedCid !== prevCid) {
    setPrevChannel(selectedChannel);
    setPrevCid(selectedCid);
    setThreadRootId(null);
  }

  // The user's NIP-30 favorite custom emojis — feeds the thread composer in
  // the side panel.
  const favorites = useFavoriteEmojis(pubkey, account?.signer);

  // Auto-select a community and channel only when the URL has not already made
  // a choice. Deep links may point at communities/channels that are still being
  // restored from the local mirror or relay list, so don't replace them just
  // because the current fold has not surfaced them yet.
  const activeCommunity = useCommunity(selectedCid ?? undefined);
  const activeChannels = use$(activeCommunity?.channelViews$) ?? NO_CHANNELS;
  // A forum post or an expanded chat thread fills the main area, so the drawer hides.
  const selectedIsForum = channelViewMode(
    activeChannels.find((channel) => channel.channel_id === selectedChannel),
  ) === "forum";
  const viewingForumPost = selectedIsForum ? Boolean(searchParams.get("post")) : Boolean(searchParams.get("expand"));
  const activeCid = activeCommunity?.material.community_id;
  // A pinned preview with no engine yet reopens from its invite when visited.
  const selectedPin = !activeCommunity ? pins.find((pin) => pin.cid === selectedCid) : undefined;
  useEffect(() => {
    if (selectedPin) openPinnedPreview(selectedPin.cid);
  }, [selectedPin]);
  // Return to the channel last opened in this community while it is still
  // accessible; otherwise fall back to the first accessible channel.
  const lastChannelId = activeCid ? getLastChannel(pubkey, activeCid) : undefined;
  const accessibleChannels = activeChannels.filter((channel) => channel.accessible);
  const landingChannelId =
    accessibleChannels.find((channel) => channel.channel_id === lastChannelId)?.channel_id ??
    accessibleChannels[0]?.channel_id;
  const defaultDestination = defaultRoute(pathname, communityIds[0], activeCid, landingChannelId);
  useEffect(() => {
    if (selectedCid && selectedChannel) setLastChannel(pubkey, selectedCid, selectedChannel);
  }, [pubkey, selectedCid, selectedChannel]);
  useEffect(() => {
    // An open modal (e.g. the rail menu's invite) survives landing on the default channel.
    if (defaultDestination) navigate(modal ? `${defaultDestination}?modal=${modal}` : defaultDestination, { replace: true });
  }, [defaultDestination, navigate, modal]);

  return (
    <div className="flex h-screen overflow-hidden max-md:h-[100dvh]">
      {(navOpen || (panelMode && !viewingForumPost && !(panelMode === "pins" && onMentions))) && (
        <div className="fixed inset-0 z-[35] bg-black/50 md:hidden" onClick={closeDrawers} />
      )}

      {/* Community rail */}
      <div
        className={`w-18 bg-base-300 flex flex-col items-center py-3 gap-2 overflow-y-auto shrink-0 max-md:fixed max-md:inset-y-0 max-md:left-0 max-md:z-40 max-md:safe-rail-y max-md:safe-x max-md:transition-transform ${
          navOpen ? "max-md:translate-x-0" : "max-md:-translate-x-full"
        }`}
      >
        {[
          ...pins.map((pin) => previews.find((preview) => preview.community.communityId === pin.cid) ?? pin),
          ...previews.filter((preview) => !pins.some((pin) => pin.cid === preview.community.communityId)),
        ].map((entry) => "community" in entry ? (
          <PreviewRailIcon
            key={entry.community.communityId}
            preview={entry}
            pinned={pins.some((pin) => pin.cid === entry.community.communityId)}
            selectedCid={selectedCid}
            onOpen={(cid) => {
              navigate(`/c/${cid}`);
              setNavOpen(false);
            }}
            onJoined={(cid) => navigate(`/c/${cid}`)}
            onClosed={(cid) => {
              if (cid === selectedCid) navigate("/");
            }}
          />
        ) : (
          <PinnedRailIcon
            key={entry.cid}
            pin={entry}
            failed={pinFailed(pinResolution.get(entry.cid))}
            active={entry.cid === selectedCid}
            onOpen={() => {
              openPinnedPreview(entry.cid, { retry: true });
              navigate(`/c/${entry.cid}`);
              setNavOpen(false);
            }}
            onUnpinned={() => {
              if (entry.cid === selectedCid) navigate("/");
            }}
          />
        ))}
        {communityIds.map((cid) => (
          <RailIcon
            key={cid}
            cid={cid}
            active={cid === selectedCid}
            onClick={() => {
              navigate(`/c/${cid}`);
              setNavOpen(false);
            }}
            onInvite={() => {
              navigate(`/c/${cid}?modal=invite`);
              setNavOpen(false);
            }}
            onSettings={() => {
              navigate(`/c/${cid}/settings`);
              setNavOpen(false);
            }}
          />
        ))}
        <div className="w-8 h-0.5 bg-base-content/10 rounded-full shrink-0" />
        <button
          className="w-12 h-12 shrink-0 rounded-3xl bg-base-200 flex items-center justify-center text-success overflow-hidden transition-all hover:rounded-2xl hover:bg-primary hover:text-primary-content"
          title="Add a community"
          onClick={() => setModal("addMenu")}
        >
          <Plus size={24} />
        </button>
        <button
          className={`w-12 h-12 shrink-0 bg-base-200 flex items-center justify-center overflow-hidden transition-all hover:rounded-2xl hover:bg-primary hover:text-primary-content ${
            onDiscover ? "rounded-2xl bg-primary text-primary-content" : "rounded-3xl text-success"
          }`}
          title="Discover"
          aria-current={onDiscover ? "page" : undefined}
          onClick={() => {
            navigate("/discover");
            setNavOpen(false);
          }}
        >
          <Compass size={24} />
        </button>
        <div className="mt-auto shrink-0">
          <ClientStatusRailIndicator active={onSync} onClick={() => {
            navigate("/sync");
            setNavOpen(false);
          }} />
        </div>
        {dmEnabled && <button
          className={`w-12 h-12 shrink-0 bg-base-200 flex items-center justify-center overflow-hidden transition-all hover:rounded-2xl hover:bg-primary hover:text-primary-content ${
            onDm ? "rounded-2xl bg-primary text-primary-content" : "rounded-3xl text-base-content/60"
          }`}
          title="Direct messages"
          onClick={() => {
            navigate("/dm");
            setNavOpen(false);
          }}
        >
          <MessageSquare size={22} />
        </button>}
        <div className="relative w-12 h-12 shrink-0">
          <button
            className={`w-full h-full bg-base-200 flex items-center justify-center overflow-hidden transition-all hover:rounded-2xl hover:bg-primary hover:text-primary-content ${
              onInvites ? "rounded-2xl bg-primary text-primary-content" : "rounded-3xl text-base-content/60"
            }`}
            title={inviteCount > 0 ? `${inviteCount} pending invite${inviteCount === 1 ? "" : "s"}` : "Invites"}
            onClick={() => {
              navigate("/invites");
              setNavOpen(false);
            }}
          >
            <Inbox size={22} />
          </button>
          {inviteCount > 0 && (
            <span className="absolute -top-1 -right-1 min-w-5 h-5 px-1 rounded-full bg-primary text-primary-content text-[11px] font-bold flex items-center justify-center pointer-events-none">
              {inviteCount > 99 ? "99+" : inviteCount}
            </span>
          )}
        </div>
        {devMode && (
          <button
            className={`w-12 h-12 shrink-0 bg-base-200 flex items-center justify-center overflow-hidden transition-all hover:rounded-2xl hover:bg-primary hover:text-primary-content ${
              onDev ? "rounded-2xl bg-primary text-primary-content" : "rounded-3xl text-base-content/60"
            }`}
            title="Developer tools"
            onClick={() => {
              navigate("/dev");
              setNavOpen(false);
            }}
          >
            <Wrench size={22} />
          </button>
        )}
        <button
          className={`w-12 h-12 shrink-0 bg-base-200 flex items-center justify-center overflow-hidden transition-all hover:rounded-2xl hover:bg-primary hover:text-primary-content ${
            onSettings ? "rounded-2xl bg-primary text-primary-content" : "rounded-3xl text-base-content/60"
          }`}
          title="Settings"
          onClick={() => {
            navigate("/settings");
            setNavOpen(false);
          }}
        >
          <Settings size={22} />
        </button>
      </div>

      {onDm ? (
        <DmView
          mobileNav={<MobileNavButton onClick={() => setNavOpen(true)} />}
          mobileNavOpen={navOpen}
          onOpenMobileNav={() => setNavOpen(true)}
          onCloseMobileNav={() => setNavOpen(false)}
        />
      ) : onSync ? (
        <SynchronizationView
          page={syncPage}
          mobileNav={<MobileNavButton onClick={() => setNavOpen(true)} />}
          onSelectPage={(p) => navigate(`/sync/${p}`)}
        />
      ) : onInvites ? (
        <InvitesView mobileNav={<MobileNavButton onClick={() => setNavOpen(true)} />} />
      ) : onDiscover ? (
        <DiscoverView mobileNav={<MobileNavButton onClick={() => setNavOpen(true)} />} />
      ) : onSettings ? (
        <SettingsView
          page={settingsPage}
          mobileNav={<MobileNavButton onClick={() => setNavOpen(true)} />}
          onSelectPage={(p) => navigate(`/settings/${p}`)}
        />
      ) : onDev ? (
        <DevView
          page={devPage}
          mobileNav={<MobileNavButton onClick={() => setNavOpen(true)} />}
          onSelectPage={(p) => navigate(`/dev/${p}`)}
        />
      ) : activeCommunity ? (
        onCommunitySettings ? (
          <CommunitySettingsView
            cid={activeCommunity.material.community_id}
            page={communitySettingsPage}
            sub={communitySettingsSub}
            mobileNav={<MobileNavButton onClick={() => setNavOpen(true)} />}
            onSelectPage={(p, sub) => navigate(`/c/${activeCommunity.material.community_id}/settings/${p}${sub ? `/${encodeURIComponent(sub)}` : ""}`)}
            onClose={() => navigate(`/c/${activeCommunity.material.community_id}`)}
          />
        ) : (
        <>
          <div
            className={`md:contents max-md:fixed max-md:inset-y-0 max-md:left-18 max-md:z-40 max-md:safe-fixed-y max-md:transition-transform ${
              navOpen ? "max-md:translate-x-0" : "max-md:-translate-x-[calc(100%+4.5rem)]"
            }`}
          >
            <Sidebar
              // Keyed so per-community local state (nickname editor, join progress)
              // never carries over to the next community or preview.
              key={activeCommunity.material.community_id}
              cid={activeCommunity.material.community_id}
              selectedChannel={selectedChannel}
              mentionsActive={onMentions}
              threadsActive={onThreads}
              onSelectChannel={(id) => {
                navigate(`/c/${activeCommunity.material.community_id}/${id}`);
                setNavOpen(false);
              }}
              onSelectMentions={() => {
                navigate(`/c/${activeCommunity.material.community_id}/mentions`);
                setNavOpen(false);
              }}
              onSelectThreads={() => {
                navigate(`/c/${activeCommunity.material.community_id}/threads`);
                setNavOpen(false);
              }}
              onNewChannel={() => setModal("channel")}
              onInvite={() => setModal("invite")}
              onSettings={() => navigate(`/c/${activeCommunity.material.community_id}/settings`)}
              onClosePreview={() => {
                // Leave first: a pinned preview's route would otherwise reopen it.
                navigate("/");
                closePreview(activeCommunity.material.community_id);
              }}
            />
          </div>
          {onThreads ? (
            <ThreadsView
              cid={activeCommunity.material.community_id}
              mobileNav={<MobileNavButton onClick={() => setNavOpen(true)} />}
              onOpenThread={(thread) => {
                const base = `/c/${activeCommunity.material.community_id}/${thread.channelId}`;
                // Opened from the Threads view, a chat thread gets the full page too.
                navigate(thread.post ? `${base}?post=${thread.rootId}` : `${base}?expand=${thread.rootId}`);
                setNavOpen(false);
              }}
            />
          ) : onMentions ? (
            <MentionsView
              cid={activeCommunity.material.community_id}
              mobileNav={<MobileNavButton onClick={() => setNavOpen(true)} />}
              onOpenChannel={(channelId, msgId) => {
                const url = msgId
                  ? `/c/${activeCommunity.material.community_id}/${channelId}?msg=${msgId}`
                  : `/c/${activeCommunity.material.community_id}/${channelId}`;
                navigate(url);
                setNavOpen(false);
              }}
            />
          ) : selectedChannel ? (
            <ChannelView
              key={`${activeCommunity.material.community_id}:${selectedChannel}`}
              cid={activeCommunity.material.community_id}
              channelId={selectedChannel}
              mobileNav={<MobileNavButton onClick={() => setNavOpen(true)} />}
              threadsOpen={panelMode === "threads"}
              membersOpen={panelMode === "members"}
              pinsOpen={panelMode === "pins"}
              onToggleThreads={toggleThreads}
              onToggleMembers={toggleMembers}
              onTogglePins={togglePins}
              onOpenThread={openThread}
            />
          ) : (
            <div className="flex-1 flex flex-col min-w-0 bg-base-100 relative">
              <div className="flex-1 flex flex-col items-center justify-center text-base-content/60 gap-2 text-center p-10">
                <div className="flex items-center justify-center"><MessageSquare size={48} /></div>
                <div>Select or create a channel to start chatting.</div>
              </div>
            </div>
          )}
          {panelMode && panelMode !== "pins" && (!viewingForumPost || onMentions) && (
            <SidePanel
              mode={panelMode}
              cid={activeCommunity.material.community_id}
              channelId={selectedChannel}
              threadRootId={threadRootId}
              favorites={favorites}
              onOpenThread={openThread}
              onCloseThread={() => setThreadRootId(null)}
              onExpandThread={(id) => {
                setThreadRootId(null);
                setPanelMode(null);
                navigate({ search: `?expand=${id}` }, { state: { fromForumFeed: true } });
              }}
              onClose={() => setPanelMode(null)}
            />
          )}
        </>
        )
      ) : (
        <div className="flex-1 flex flex-col min-w-0 bg-base-100 relative">
          <div className="h-12 safe-topbar flex items-center px-4 border-b border-base-300 shadow-sm shrink-0 md:hidden">
            <MobileNavButton onClick={() => setNavOpen(true)} />
          </div>
          {selectedPin ? (
            <PinnedPreviewStatus
              pin={selectedPin}
              resolution={pinResolution.get(selectedPin.cid)}
              onUnpin={() => {
                unpinPreview(selectedPin.cid).catch((error: unknown) => toastError(error, "Could not unpin"));
                navigate("/");
              }}
            />
          ) : !restored ? (
            <div className="flex-1 flex items-center justify-center">
              <span className="loading loading-spinner text-base-content/40" aria-label="Loading communities" />
            </div>
          ) : (
          <div className="flex-1 flex flex-col items-center justify-center text-base-content/60 gap-2 text-center p-10">
            <div className="text-5xl leading-none" aria-hidden="true">🪗</div>
            <h2 className="text-2xl font-bold text-base-content m-0">Welcome to Accordion</h2>
            <div>Create your own community or join one with an invite link.</div>
            <div className="flex flex-wrap justify-center gap-3 mt-3">
              <button className="btn btn-primary" onClick={() => setModal("create")}>
                Create a community
              </button>
              <button className="btn btn-ghost" onClick={() => setModal("join")}>
                Join with a link
              </button>
            </div>
          </div>
          )}
        </div>
      )}

      {/* Modals */}
      {modal === "addMenu" && (
        <Modal onClose={() => setModal(null)}>
          <h2 className="text-lg font-bold mb-4">Add a community</h2>
          <button className="btn btn-primary btn-block mb-2.5" onClick={() => setModal("create")}>
            Create my own
          </button>
          <button className="btn btn-ghost btn-block" onClick={() => setModal("join")}>
            Join with an invite link
          </button>
        </Modal>
      )}
      {modal === "create" && (
        <CreateCommunityModal
          onClose={() => setModal(null)}
          onCreated={(id) => navigate(`/c/${id}`)}
        />
      )}
      {(modal === "join" || inviteMatch) && (
        <JoinModal
          initialLink={inviteMatch ? window.location.href : ""}
          onClose={() => (inviteMatch ? navigate("/") : setModal(null))}
          onJoined={(id) => navigate(`/c/${id}`)}
          onPreview={(id) => navigate(`/c/${id}`)}
        />
      )}
      {modal === "channel" && activeCommunity && (
        <CreateChannelModal cid={activeCommunity.material.community_id} onClose={() => setModal(null)} />
      )}
      {modal === "invite" && activeCommunity && (
        <InviteModal
          cid={activeCommunity.material.community_id}
          onClose={() => setModal(null)}
          onManage={() => {
            setModal(null);
            navigate(`/c/${activeCommunity.material.community_id}/settings/invites`);
          }}
        />
      )}
    </div>
  );
}

function MobileNavButton({ onClick }: { onClick: () => void }) {
  return (
    <button className="btn btn-ghost btn-sm btn-circle shrink-0 md:hidden" title="Menu" onClick={onClick}>
      <Menu size={22} />
    </button>
  );
}

function RailIcon({ cid, active, onClick, onInvite, onSettings }: {
  cid: string;
  active: boolean;
  onClick: () => void;
  onInvite: () => void;
  onSettings: () => void;
}) {
  const community = useCommunity(cid);
  const metadata = use$(community?.metadata$);
  const name = metadata?.name ?? community?.material.name ?? "";
  const iconUrl = useDecryptedImage(community, "icon");
  const menu = useContextMenu();
  return (
    <div className="relative w-12 h-12 shrink-0">
      <button
        {...menu.triggerProps}
        className={`w-full h-full relative overflow-hidden flex items-center justify-center font-semibold text-base-content text-lg bg-base-200 transition-all select-none [-webkit-touch-callout:none] hover:rounded-2xl hover:bg-primary hover:text-primary-content ${
          active
            ? "rounded-2xl before:content-[''] before:absolute before:-left-4 before:w-2 before:h-10 before:rounded-r before:bg-base-content"
            : "rounded-3xl"
        }`}
        title={name}
        aria-haspopup="menu"
        onClick={onClick}
      >
        {iconUrl ? <img className="w-full h-full object-cover pointer-events-none" src={iconUrl} alt="" draggable={false} /> : name.slice(0, 2).toUpperCase()}
      </button>
      <CommunityStatusDot cid={cid} />
      {menu.anchor && community && (
        <ContextMenu anchor={menu.anchor} label={name} triggerRef={menu.triggerRef} onClose={menu.close}>
          <CommunityMenuItems community={community} onInvite={onInvite} onSettings={onSettings} />
        </ContextMenu>
      )}
    </div>
  );
}

/** A joined community's rail actions. */
function CommunityMenuItems({ community, onInvite, onSettings }: {
  community: ConcordCommunity;
  onInvite: () => void;
  onSettings: () => void;
}) {
  const unread = useCommunityUnread(community);
  const dissolved = use$(community.dissolved$) ?? false;
  const canInvite = use$(() => community.can$(PERM.CREATE_INVITE), [community]) ?? false;
  const hasUnread = !!unread && [...unread.channels.values()].some((channel) =>
    channel.messages.count > 0 || channel.mentions.count > 0 || channel.threadReplies.count > 0);
  return (
    <>
      {hasUnread && (
        <ContextMenuItem onSelect={() => {
          community.markAllRead(unread).catch((error: unknown) => toastError(error, "Could not mark as read"));
        }}>
          <CheckCheck size={18} aria-hidden="true" /> Mark as read
        </ContextMenuItem>
      )}
      {canInvite && !dissolved && (
        <ContextMenuItem onSelect={onInvite}><UserPlus size={18} aria-hidden="true" /> Invite people</ContextMenuItem>
      )}
      <ContextMenuItem onSelect={onSettings}><Settings size={18} aria-hidden="true" /> Settings</ContextMenuItem>
    </>
  );
}

/** A community being previewed, set apart from joined ones by a dashed outline. */
function PreviewRailIcon({ preview, pinned, selectedCid, onOpen, onJoined, onClosed }: {
  preview: CommunityPreview;
  pinned: boolean;
  selectedCid: string | null;
  onOpen: (cid: string) => void;
  onJoined: (cid: string) => void;
  onClosed: (cid: string) => void;
}) {
  const community = preview.community;
  const metadata = use$(community.metadata$);
  const iconUrl = useDecryptedImage(community, "icon");
  const cid = community.communityId;
  const name = metadata?.name ?? preview.bundle.name;
  const active = cid === selectedCid;
  const menu = useContextMenu();
  return (
    <div className="relative w-12 h-12 shrink-0">
      <button
        {...menu.triggerProps}
        className={`w-full h-full relative overflow-hidden flex items-center justify-center font-semibold text-base-content text-lg bg-base-200 border-2 border-dashed border-base-content/40 transition-all select-none [-webkit-touch-callout:none] hover:rounded-2xl ${
          active
            ? "rounded-2xl before:content-[''] before:absolute before:-left-4 before:w-2 before:h-10 before:rounded-r before:bg-base-content"
            : "rounded-3xl"
        }`}
        title={`${pinned ? "Pinned preview" : "Preview"}: ${name}`}
        aria-haspopup="menu"
        onClick={() => onOpen(cid)}
      >
        {iconUrl ? <img className="w-full h-full object-cover pointer-events-none" src={iconUrl} alt="" draggable={false} /> : name.slice(0, 2).toUpperCase()}
      </button>
      {menu.anchor && (
        <ContextMenu anchor={menu.anchor} label={name} triggerRef={menu.triggerRef} onClose={menu.close}>
          <ContextMenuItem onSelect={() => {
            joinPreview(cid).then(onJoined, (error: unknown) => toastError(describeJoinError(error, undefined)));
          }}>
            <LogIn size={18} aria-hidden="true" /> Join
          </ContextMenuItem>
          {pinned ? (
            <ContextMenuItem onSelect={() => void unpinPreview(cid).catch((error: unknown) => toastError(error, "Could not unpin"))}>
              <PinOff size={18} aria-hidden="true" /> Unpin
            </ContextMenuItem>
          ) : preview.link && (
            <ContextMenuItem onSelect={() => {
              pinPreview(cid).catch((error: unknown) => toastError(error, "Could not pin"));
            }}>
              <Pin size={18} aria-hidden="true" /> Pin
            </ContextMenuItem>
          )}
          <ContextMenuItem onSelect={() => {
            onClosed(cid);
            closePreview(cid);
          }}>
            <X size={18} aria-hidden="true" /> Close preview
          </ContextMenuItem>
        </ContextMenu>
      )}
    </div>
  );
}

function pinFailed(resolution: PinResolution | undefined): boolean {
  return resolution !== undefined && resolution !== "loading";
}

const PIN_FAILURE: Record<Exclude<PinResolution, "loading">, string> = {
  revoked: "Invite revoked",
  missing: "Invite unavailable",
  invalid: "Invite invalid",
};

/** A pinned preview not open yet: it reopens from its invite link when opened. */
function PinnedRailIcon({ pin, failed, active, onOpen, onUnpinned }: {
  pin: PreviewPin;
  failed: boolean;
  active: boolean;
  onOpen: () => void;
  onUnpinned: () => void;
}) {
  const menu = useContextMenu();
  return (
    <div className="relative w-12 h-12 shrink-0">
      <button
        {...menu.triggerProps}
        className={`w-full h-full relative overflow-hidden flex items-center justify-center font-semibold text-lg bg-base-200 border-2 border-dashed transition-all select-none [-webkit-touch-callout:none] hover:rounded-2xl ${
          failed ? "border-error/60 text-base-content/50" : "border-base-content/40 text-base-content"
        } ${
          active
            ? "rounded-2xl before:content-[''] before:absolute before:-left-4 before:w-2 before:h-10 before:rounded-r before:bg-base-content"
            : "rounded-3xl"
        }`}
        title={`Pinned preview: ${pin.name}`}
        aria-haspopup="menu"
        onClick={onOpen}
      >
        {pin.name.slice(0, 2).toUpperCase()}
      </button>
      {menu.anchor && (
        <ContextMenu anchor={menu.anchor} label={pin.name} triggerRef={menu.triggerRef} onClose={menu.close}>
          <ContextMenuItem onSelect={onOpen}><Eye size={18} aria-hidden="true" /> Open</ContextMenuItem>
          <ContextMenuItem onSelect={() => {
            unpinPreview(pin.cid).catch((error: unknown) => toastError(error, "Could not unpin"));
            onUnpinned();
          }}>
            <PinOff size={18} aria-hidden="true" /> Unpin
          </ContextMenuItem>
        </ContextMenu>
      )}
    </div>
  );
}

/** The main area while a pinned preview reopens, or why it could not. */
function PinnedPreviewStatus({ pin, resolution, onUnpin }: {
  pin: PreviewPin;
  resolution: PinResolution | undefined;
  onUnpin: () => void;
}) {
  if (!resolution || resolution === "loading") {
    return (
      <div className="flex-1 flex items-center justify-center">
        <span className="loading loading-spinner text-base-content/40" aria-label={`Opening ${pin.name}`} />
      </div>
    );
  }
  return (
    <div className="flex-1 flex flex-col items-center justify-center gap-3 text-center p-10">
      <h2 className="text-xl font-bold m-0">{pin.name}</h2>
      <p role="alert" className="text-error m-0">{PIN_FAILURE[resolution]}</p>
      <div className="flex flex-wrap justify-center gap-3">
        <button className="btn btn-primary" onClick={() => openPinnedPreview(pin.cid, { retry: true })}>Retry</button>
        <button className="btn btn-ghost" onClick={onUnpin}>Unpin</button>
      </div>
    </div>
  );
}

/** Joins the previewed community: records membership and publishes the Guestbook Join. */
function JoinPreviewButton({ cid, onClose }: { cid: string; onClose: () => void }) {
  const syncError = usePreview(cid)?.error;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function join() {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await joinPreview(cid);
    } catch (e) {
      setError(describeJoinError(e, undefined));
      setBusy(false);
    }
  }
  return (
    <div className="p-3 border-b border-base-300 shrink-0">
      <button className="btn btn-primary btn-block" onClick={join} disabled={busy}>
        {busy ? <><Loader2 size={18} className="animate-spin" /> Joining…</> : "Join community"}
      </button>
      {(error || syncError) && <p role="alert" className="text-error text-xs mt-2">{error || syncError}</p>}
      <button className="btn btn-ghost btn-block mt-2" onClick={onClose} disabled={busy}>Close preview</button>
    </div>
  );
}

// One text-channel row. An unread channel reads at full contrast and semibold
// (an unselected read one is dimmed), with the count as a trailing pill —
// tinted `error` when something in it mentions you, so a mention is findable
// without reading every badge.
/**
 * One channel in the sidebar. Every channel carries chat *and* can host a call
 * (the package models no voice/text split), so a row shows the unread badge and,
 * whenever a call is live in it, the participant count and roster underneath.
 */
function ChannelRow({
  cid,
  channel,
  selected,
  unread,
  onSelect,
}: {
  cid: string;
  channel: ChannelMetadata;
  selected: boolean;
  unread: ChannelUnread | undefined;
  onSelect: () => void;
}) {
  const call = useCall();
  const community = useCommunity(cid);
  const { fold, roster } = useChannelRoster(cid, channel.channel_id);
  const syncing = useChannelSyncing(community, channel.channel_id);
  const inThisCall = call.active?.channelId === channel.channel_id && call.active?.cid === cid;
  const inCall = fold.present.length > 0;
  const count = unread?.messages.count ?? 0;
  const has = count > 0;
  const mention = (unread?.mentions.count ?? 0) > 0;
  return (
    <div className="mb-px">
      <button
        data-channel-row={channel.name}
        className={`flex items-center gap-1.5 px-2 py-1.5 rounded w-full text-left ${
          selected
            ? "bg-base-300 text-base-content font-medium"
            : has
              ? "text-base-content font-semibold hover:bg-base-300"
              : "text-base-content/60 font-medium hover:bg-base-300 hover:text-base-content"
        }`}
        onClick={onSelect}
      >
        {/* While its messages are being read, the channel's icon becomes a spinner. */}
        <span className="inline-flex items-center text-base-content/60" title={syncing ? "Syncing" : undefined}>
          {syncing
            ? <Loader2 size={16} className="motion-safe:animate-spin" aria-label="Syncing" />
            : channel.private ? <Lock size={16} /> : <Hash size={16} />}
        </span>
        <span className="truncate">{channel.name}</span>
        {inThisCall && <span className="w-2 h-2 rounded-full bg-success ml-auto shrink-0" title="You're in this call" />}
        {inCall && (
          <span
            className={`shrink-0 inline-flex items-center gap-0.5 text-[11px] font-semibold text-base-content/60 bg-base-300 rounded-lg px-1.5 py-px ${
              inThisCall ? "ml-1.5" : "ml-auto"
            }`}
            title={`${fold.present.length} in call`}
          >
            <Volume2 size={11} />
            {fold.present.length}
          </span>
        )}
        {has && (
          <span
            data-unread-badge
            data-mention={mention ? "true" : "false"}
            className={`shrink-0 min-w-5 h-5 px-1 rounded-full text-[11px] font-bold flex items-center justify-center pointer-events-none ${
              inThisCall || inCall ? "ml-1.5" : "ml-auto"
            } ${mention ? "bg-error text-error-content" : "bg-base-content/20 text-base-content"}`}
            title={`${unreadLabel(unread!.messages)} unread message${count === 1 ? "" : "s"}${mention ? ", mentions you" : ""}`}
          >
            {unreadLabel(unread!.messages)}
          </span>
        )}
      </button>
      {roster.length > 0 && (
        <div className="flex flex-col gap-0.5 pt-0.5 pb-1 pl-[26px]">
          {roster.map((r) => (
            <div key={r.identity} className="flex items-center gap-1.5 text-[13px] text-base-content/60">
              {r.author ? (
                <>
                  <UserAvatar pubkey={r.author} className="w-5 h-5" />
                  <span className="truncate"><UserName pubkey={r.author} community={community} /></span>
                </>
              ) : (
                <span className="italic opacity-70">Unverified</span>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function Sidebar({
  cid,
  selectedChannel,
  mentionsActive,
  threadsActive,
  onSelectChannel,
  onSelectMentions,
  onSelectThreads,
  onNewChannel,
  onInvite,
  onSettings,
  onClosePreview,
}: {
  cid: string;
  selectedChannel: string | null;
  mentionsActive: boolean;
  threadsActive: boolean;
  onSelectChannel: (id: string) => void;
  onSelectMentions: () => void;
  onSelectThreads: () => void;
  onNewChannel: () => void;
  onInvite: () => void;
  onSettings: () => void;
  onClosePreview: () => void;
}) {
  const community = useCommunity(cid);
  const previewing = Boolean(usePreview(cid));
  const account = useActiveAccount();
  const pubkey = account?.pubkey ?? "";
  const metadata = use$(community?.metadata$);
  // The SDK's sidebar: accessible channels grouped under their categories.
  const channelGroups = use$(community?.arrangement$) ?? NO_GROUPS;
  const dissolved = use$(community?.dissolved$) ?? false;
  // A preview writes nothing, so it offers no member or staff controls.
  const readOnly = dissolved || previewing;
  // The `$` forms, not the `canDo` snapshots: these gate rendered controls, so
  // they have to re-emit when a role grant changes the answer.
  const canManageChannels = use$(() => community?.can$(PERM.MANAGE_CHANNELS), [community]) ?? false;
  const canInvite = use$(() => community?.can$(PERM.CREATE_INVITE), [community]) ?? false;
  const canNickname = use$(() => community?.can$(PERM.CHANGE_NICKNAME), [community]) ?? false;
  const [editingNickname, setEditingNickname] = useState(false);
  const bannerUrl = useDecryptedImage(community, "banner");
  const readState = useReadState(pubkey);

  // Only accessible channels appear in navigation and contribute to badges.
  const channelIds = useMemo(() => channelGroups.flatMap((g) => g.channels.map((c) => c.channel_id)), [channelGroups]);
  const unread = useCommunityUnread(community);
  const mentionUnread = unread?.mentions.count ?? 0;
  // Thread cursors fall back to the community baseline, so pre-join replies read as read.
  useEffect(() => {
    if (cid && pubkey && !previewing) ensureBaseline(pubkey, cid);
  }, [cid, pubkey, previewing]);
  // Threads you're part of with replies you haven't seen: a dot, never a mention count.
  const threads = useParticipatedThreads(community, channelIds, pubkey);
  const threadsNew = threads.some((t) => threadHasNew(t, pubkey, getThreadLastRead(readState, cid, t.rootId)));

  const identity = (
    <>
      <UserAvatar pubkey={pubkey} />
      <div className="flex-1 overflow-hidden text-left">
        <div className="text-sm font-semibold text-base-content truncate">
          <UserName pubkey={pubkey} community={community} />
        </div>
        <div className="text-[11px] text-base-content/60 truncate">{previewing ? "Previewing" : pubkey === community?.material.owner ? "Owner" : "Member"}</div>
      </div>
    </>
  );

  return (
    <div className="w-60 bg-base-200 flex flex-col shrink-0 max-md:h-full">
      {bannerUrl && <div className="h-25 bg-cover bg-center shrink-0" style={{ backgroundImage: `url(${bannerUrl})` }} />}
      <div
        className={`h-12 px-4 flex items-center justify-between border-b border-base-300 shadow-sm font-semibold text-base-content shrink-0 ${
          bannerUrl ? "-mt-5 bg-gradient-to-b from-transparent to-base-200" : ""
        }`}
      >
        <div className="min-w-0 flex flex-col">
          <span className="truncate" title={cid}>{metadata?.name ?? community?.material.name}</span>
          {metadata?.description && (
            <span className="truncate text-xs font-normal text-base-content/60" title={metadata.description}>
              {metadata.description}
            </span>
          )}
        </div>
        {!previewing && (
          <div className="flex items-center gap-1 shrink-0">
            <button className="btn btn-ghost btn-sm btn-circle" title="Community settings" onClick={onSettings}>
              <Settings size={18} />
            </button>
          </div>
        )}
      </div>
      {previewing && <JoinPreviewButton key={cid} cid={cid} onClose={onClosePreview} />}
      {dissolved && (
        <div className="text-error text-sm p-3">
          This community has been dissolved. It is now read-only.
        </div>
      )}
      <div className="flex-1 overflow-y-auto p-2">
        <button
          data-mentions-row
          className={`flex items-center gap-1.5 px-2 py-1.5 rounded w-full text-left mb-1 ${
            mentionsActive
              ? "bg-base-300 text-base-content font-medium"
              : mentionUnread > 0
                ? "text-base-content font-semibold hover:bg-base-300"
                : "text-base-content/60 font-medium hover:bg-base-300 hover:text-base-content"
          }`}
          onClick={onSelectMentions}
        >
          <span className="inline-flex items-center text-base-content/60"><AtSign size={16} /></span>
          <span>Mentions</span>
          {mentionUnread > 0 && (
            <span
              className="ml-auto shrink-0 min-w-5 h-5 px-1 rounded-full text-[11px] font-bold flex items-center justify-center pointer-events-none bg-error text-error-content"
              title={`${unreadLabel(unread!.mentions)} unread mention${mentionUnread === 1 ? "" : "s"}`}
            >
              {unreadLabel(unread!.mentions)}
            </span>
          )}
        </button>
        <button
          data-threads-row
          className={`flex items-center gap-1.5 px-2 py-1.5 rounded w-full text-left mb-1 ${
            threadsActive
              ? "bg-base-300 text-base-content font-medium"
              : threadsNew
                ? "text-base-content font-semibold hover:bg-base-300"
                : "text-base-content/60 font-medium hover:bg-base-300 hover:text-base-content"
          }`}
          onClick={onSelectThreads}
        >
          <span className="inline-flex items-center text-base-content/60"><MessagesSquare size={16} /></span>
          <span>Threads</span>
          {threadsNew && <span className="ml-auto mr-1.5 size-2 rounded-full bg-primary" title="New replies in your threads" />}
        </button>
        <div className="flex justify-between items-center text-[11px] uppercase text-base-content/60 font-semibold pt-4 px-2 pb-1">
          <span>Channels</span>
          {canManageChannels && !readOnly && (
            <button className="btn btn-ghost btn-xs btn-circle" title="Create channel" onClick={onNewChannel}>
              <Plus size={16} />
            </button>
          )}
        </div>
        {channelGroups.map((group) => (
          <Fragment key={group.category?.id ?? "uncategorized"}>
            {group.category && (
              <div className="text-[11px] uppercase text-base-content/60 font-semibold pt-3 px-2 pb-1 truncate">
                {group.category.name || "Unnamed category"}
              </div>
            )}
            {group.channels.map((ch) => (
              <ChannelRow
                key={ch.channel_id}
                cid={cid}
                channel={ch}
                selected={ch.channel_id === selectedChannel}
                unread={unread?.channels.get(ch.channel_id)}
                onSelect={() => onSelectChannel(ch.channel_id)}
              />
            ))}
          </Fragment>
        ))}
        {canInvite && !readOnly && (
          <button
            className="flex items-center gap-1.5 px-2 py-1.5 rounded w-full text-left font-medium mt-3 text-success hover:bg-base-300"
            onClick={onInvite}
          >
            <span className="inline-flex items-center"><UserPlus size={16} /></span>
            <span>Invite people</span>
          </button>
        )}
      </div>
      <div className="h-13 bg-base-300 flex items-center px-2 gap-2 shrink-0">
        {canNickname && !readOnly && community ? (
          <button className="flex-1 min-w-0 flex items-center gap-2 rounded-lg p-1 -m-1 hover:bg-base-200"
            title="Change your nickname in this community" onClick={() => setEditingNickname(true)}>
            {identity}
          </button>
        ) : (
          <div className="flex-1 min-w-0 flex items-center gap-2">{identity}</div>
        )}
        <ThemeToggle />
        <button
          className="btn btn-ghost btn-sm btn-circle"
          title="Sign out"
          onClick={() => {
            if (account) void logoutAccount(account.pubkey);
          }}
        >
          <LogOut size={18} />
        </button>
      </div>
      {editingNickname && community && (
        <NicknameModal community={community} pubkey={pubkey} onClose={() => setEditingNickname(false)} />
      )}
    </div>
  );
}

function MentionsView({
  cid,
  mobileNav,
  onOpenChannel,
}: {
  cid: string;
  mobileNav: React.ReactNode;
  onOpenChannel: (channelId: string, msgId?: string) => void;
}) {
  const community = useCommunity(cid);
  const account = useActiveAccount();
  const pubkey = account?.pubkey ?? "";
  const metadata = use$(community?.metadata$);
  const channels = use$(community?.channelViews$) ?? NO_CHANNELS;

  // React to local key access changes as well as channel metadata changes.
  const readableChannelIds = useMemo(
    () =>
      channels
        .filter((c) => c.accessible)
        .map((c) => c.channel_id),
    [channels],
  );
  const mentions = useMentions(community, cid, readableChannelIds, pubkey);

  // Unread mentions stay unread here; reading their channel acknowledges them.
  const unreadMentions = use$(() => community?.unreadMentions$(), [community]);
  const unreadIds = useMemo(() => new Set(unreadMentions?.map((m) => m.rumor.id)), [unreadMentions]);

  const channelName = useCallback(
    (channelId: string) => channels.find((c) => c.channel_id === channelId)?.name ?? "unknown",
    [channels],
  );

  return (
    <div className="flex-1 flex flex-col min-w-0 bg-base-100 relative">
      <div className="h-12 safe-topbar flex items-center px-4 gap-2 border-b border-base-300 shadow-sm shrink-0">
        {mobileNav}
        <span className="inline-flex items-center text-base-content/60"><AtSign size={20} /></span>
        <span className="font-semibold text-base-content">Mentions</span>
        <span className="text-base-content/60 text-[13px] border-l border-base-300 pl-2 ml-1 max-md:hidden">
          {metadata?.name ?? community?.material.name}
        </span>
      </div>
      <div className="flex-1 overflow-y-auto">
        {mentions.length === 0 ? (
          <div className="flex flex-col items-center justify-center h-full text-base-content/60 gap-2 text-center p-10">
            <div className="flex items-center justify-center"><AtSign size={48} /></div>
            <div>No mentions yet. When someone mentions you in a channel, it will show up here.</div>
          </div>
        ) : (
          <div className="max-w-[min(860px,calc(100%-24px))] mx-auto py-4">
            {mentions.map((m) => {
              const isNew = unreadIds.has(m.id);
              return (
                <Fragment key={m.id}>
                  <button
                    className="group flex gap-3.5 px-4 py-2 w-full text-left hover:bg-base-200 rounded-lg max-sm:gap-2.5 max-sm:px-2"
                    onClick={() => onOpenChannel(m.channelId, m.id)}
                  >
                    <UserAvatar pubkey={m.author} className="w-10 h-10 mt-0.5 shrink-0 max-sm:w-8 max-sm:h-8" />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-baseline gap-2 flex-wrap">
                        <span className="font-semibold shrink-0" style={{ color: colorFor(m.author) }}>
                          <UserName pubkey={m.author} community={community} />
                        </span>
                        <span className="text-[11px] text-base-content/60 shrink-0">{formatTime(m.ms)}</span>
                        <span className="inline-flex items-center gap-1 text-[11px] text-base-content/60 shrink-0">
                          <Hash size={11} />{channelName(m.channelId)}
                        </span>
                        {isNew && <span className="ml-auto size-2 shrink-0 self-center rounded-full bg-error" title="Unread" data-unread-mention />}
                      </div>
                      <div className="text-base-content/90 break-words">
                        <MessageContent community={community} channelId={m.channelId} text={m.content} attachments={m.attachments} emojiTags={m.emojiTags} mentionSource={m.raw} collapse={false} embeds={false} />
                      </div>
                    </div>
                  </button>
                </Fragment>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * The right-hand side panel: hosts either the member roster or the channel's
 * threads/thread view. Opened from the sidebar (members) or the chat header
 * (threads); closed via its own close button. Replaces the old always-on
 * member list and the floating thread overlay.
 *
 * The panel separates from the chat by surface colour (base-200 against the
 * chat's base-100) rather than a rule, and its contents avoid card chrome — the
 * whole right side reads as one flat surface.
 */
function SidePanel({
  mode,
  cid,
  channelId,
  threadRootId,
  favorites,
  onOpenThread,
  onCloseThread,
  onExpandThread,
  onClose,
}: {
  mode: "members" | "threads";
  cid: string;
  channelId: string | null;
  threadRootId: string | null;
  favorites: Emoji[];
  onOpenThread: (id: string) => void;
  onCloseThread: () => void;
  onExpandThread: (rootId: string) => void;
  onClose: () => void;
}) {
  const community = useCommunity(cid);
  const dissolved = use$(community?.dissolved$) ?? false;
  const previewing = Boolean(usePreview(cid));
  const title = mode === "members" ? "Members" : threadRootId ? "Thread" : "Threads";
  return (
    <aside className="w-88 shrink-0 flex flex-col bg-base-200 min-h-0 max-md:fixed max-md:inset-y-0 max-md:right-0 max-md:z-40 max-md:w-[min(400px,92vw)] max-md:safe-fixed-y max-md:shadow-2xl">
      <div className="h-12 shrink-0 flex items-center justify-between gap-3 px-4">
        <span className="font-bold text-base-content">{title}</span>
        <span className="flex items-center gap-1">
          {mode === "threads" && threadRootId && (
            <button className="btn btn-ghost btn-sm btn-circle" title="Open full page" onClick={() => onExpandThread(threadRootId)}>
              <Maximize2 size={18} />
            </button>
          )}
          <button className="btn btn-ghost btn-sm btn-circle" title="Close panel" onClick={onClose}>
            <X size={18} />
          </button>
        </span>
      </div>
      <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
        {mode === "members" ? (
          <MemberList cid={cid} />
        ) : channelId ? (
          <ThreadsPanel
            cid={cid}
            channelId={channelId}
            threadRootId={threadRootId}
            canWrite={!dissolved && !previewing}
            favorites={favorites}
            onOpenThread={onOpenThread}
            onCloseThread={onCloseThread}
          />
        ) : (
          <div className="h-full min-h-[260px] flex flex-col items-center justify-center gap-2 text-center text-base-content/60">
            <MessageSquare size={36} />
            <div className="text-base-content font-bold">Select a channel to see its threads.</div>
          </div>
        )}
      </div>
    </aside>
  );
}

function MemberList({ cid }: { cid: string }) {
  const community = useCommunity(cid);
  const membersState = use$(community?.members$) ?? NO_MEMBERS;
  const roles = use$(community?.roles$) ?? NO_ROLES;
  const grants = use$(community?.grants$) ?? NO_GRANTS;
  const banlist = use$(community?.banlist$) ?? NO_MEMBERS;
  const names = useCommunityUserNames(community);
  const owner = community?.material.owner ?? "";
  const rolesById = useMemo(() => new Map(roles.map((r) => [r.role_id, r])), [roles]);
  // Alphabetical by shown name (nickname first), pubkey breaking ties.
  const byName = (a: string, b: string) =>
    (names.get(a) ?? a).localeCompare(names.get(b) ?? b, undefined, { sensitivity: "base" }) || a.localeCompare(b);

  // Each member's highest-authority Role, Discord-style: a
  // member is hoisted under one role only. The owner is special-cased above.
  const primaryRole = useCallback(
    (m: string): Role | undefined => {
      let best: Role | undefined;
      for (const id of grants.get(m) ?? []) {
        const r = rolesById.get(id);
        if (r && isCommunityRole(r) && (r.rank === undefined || r.display) && (!best || compareRoles(r, best) < 0)) best = r;
      }
      return best;
    },
    [grants, rolesById],
  );

  const row = (m: string, role?: Role) => (
    <div className="flex items-center gap-2.5 px-2 py-1.5 rounded cursor-pointer hover:bg-base-300" key={m}>
      <UserAvatar pubkey={m} />
      <span className="font-medium truncate" style={role ? { color: roleColor(role.color) } : undefined}>
        <UserName pubkey={m} community={community} />
      </span>
      {m === owner ? (
        <span className="badge badge-warning badge-sm ml-auto">Owner</span>
      ) : (
        role && (
          <span className="badge badge-sm ml-auto text-white" style={{ background: roleColor(role.color) }}>
            {role.name}
          </span>
        )
      )}
    </div>
  );

  const members = [...membersState];
  const ownerMembers = members.filter((m) => m === owner);
  // Group the rest under their highest role, in authority order (lowest
  // `position` first), then a trailing roleless "Members" section.
  const nonOwner = members.filter((m) => m !== owner);
  const roleless = nonOwner.filter((m) => !primaryRole(m)).sort(byName);
  const sections = [...roles]
    .sort(compareRoles)
    .map((r) => ({ role: r, members: nonOwner.filter((m) => primaryRole(m)?.role_id === r.role_id).sort(byName) }))
    .filter((s) => s.members.length > 0);

  return (
    <div className="flex-1 min-h-0 overflow-y-auto py-4 px-2">
      {ownerMembers.length > 0 && (
        <>
          <h4 className="text-[11px] uppercase text-base-content/60 px-2 pb-1.5 mt-2 mb-1">Owner</h4>
          {ownerMembers.map((m) => row(m))}
        </>
      )}
      {sections.map((s) => (
        <div key={s.role.role_id}>
          <h4 className="text-[11px] uppercase px-2 pb-1.5 mt-2 mb-1" style={{ color: roleColor(s.role.color) }}>
            {s.role.name} — {s.members.length}
          </h4>
          {s.members.map((m) => row(m, s.role))}
        </div>
      ))}
      {roleless.length > 0 && (
        <>
          <h4 className="text-[11px] uppercase text-base-content/60 px-2 pb-1.5 mt-2 mb-1">Members — {roleless.length}</h4>
          {roleless.map((m) => row(m))}
        </>
      )}
      {members.length === 0 && <p className="text-base-content/60 p-2">No members yet.</p>}
      {banlist.size > 0 && (
        <>
          <h4 className="text-[11px] uppercase text-error px-2 pb-1.5 mt-3 mb-1">Banned — {banlist.size}</h4>
          {[...banlist].sort(byName).map((m) => (
            <div className="flex items-center gap-2.5 px-2 py-1.5 rounded opacity-60" key={m}>
              <UserAvatar pubkey={m} />
              <span className="font-medium truncate">
                <UserName pubkey={m} community={community} />
              </span>
              <span className="badge badge-sm ml-auto border-0 bg-error/15 text-error">Banned</span>
            </div>
          ))}
        </>
      )}
    </div>
  );
}
