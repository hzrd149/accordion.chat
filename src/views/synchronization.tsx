import type { ConcordChannel, ConcordChannelSyncStatus, ConcordCommunity, ConcordCommunityStatus, ConcordPlaneSyncCoverage, ConcordPrivateChannelStatus } from "@applesauce/concord";
import { normalizeURL } from "applesauce-core/helpers/url";
import { use$ } from "applesauce-react/hooks";
import { Activity, CircleCheck, CircleMinus, Database, Gauge, Hash, History, Inbox, Loader2, Lock, Radio } from "lucide-react";
import { useId, useMemo, useState } from "react";
import type { ReactNode } from "react";
import { asyncScheduler, debounce, distinctUntilChanged, map, of, throttleTime, timer } from "rxjs";
import type { Observable } from "rxjs";
import { RelayInfo } from "../components/ServerInfo";
import { ConcordDataCoverage } from "../components/ConcordDataCoverage";
import { summarizeRelaySyncMethods, summarizeSyncCoverage, type RelaySyncMethods } from "../helpers/concord-sync-coverage";
import { planeLabels, rumorKindLabel, type PlaneLabel } from "../helpers/concord-plane-labels";
import { CommunityListSyncStatus } from "../components/CommunityListSyncStatus";
import { useCommunity } from "../hooks/use-community";
import { useConcord } from "../hooks/use-concord";
import { pool } from "../nostr";
import { activeConcordAutomation } from "../services/concord-automation";
import { syncActivity$ } from "../services/concord-sync-activity";

const phaseLabels = {
  idle: "Waiting",
  syncing: "Syncing",
  live: "Live",
  removed: "Access removed",
  error: "Failed",
  dissolved: "Dissolved",
};

function Status({ status }: { status: ConcordCommunityStatus | ConcordPrivateChannelStatus }) {
  const tone = status.error || status.phase === "error" ? "badge-error"
    : status.phase === "syncing" ? "badge-info"
    : status.phase === "live" && status.connected ? "badge-success" : "badge-ghost";
  const label = status.error ? phaseLabels.error
    : status.phase === "live" && !status.connected ? "Live · offline"
    : phaseLabels[status.phase];
  return (
    <span className={`badge badge-soft badge-sm ${tone}`}>
      {status.phase === "syncing" && !status.error && <Loader2 size={12} className="motion-safe:animate-spin" aria-hidden="true" />}
      {label}
    </span>
  );
}

// Show discoveries immediately. Give a transient empty snapshot time to recover
// before removing a section and moving everything below it.
function settleEmpty<T>(isEmpty: (value: T) => boolean) {
  return (source: Observable<T>) => source.pipe(
    debounce((value) => isEmpty(value) ? timer(500) : of(0)),
  );
}

const settleRelayTargets = settleEmpty<string[]>((urls) => !urls.length);

type SyncTab = { id: string; label: ReactNode; render: () => ReactNode };

/** Full-width tabs; only the selected tab mounts (and subscribes). */
function Tabs({ tabs }: { tabs: SyncTab[] }) {
  const [selected, setSelected] = useState<string>();
  const panelId = useId();
  const active = tabs.find((tab) => tab.id === selected) ?? tabs[0];
  return (
    <div className="min-w-0">
      <div role="tablist" className="tabs tabs-border overflow-x-auto border-b border-base-300 px-2">
        {tabs.map((tab) => (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={tab.id === active?.id}
            aria-controls={panelId}
            className={`tab gap-2 whitespace-nowrap ${tab.id === active?.id ? "tab-active" : ""}`}
            onClick={() => setSelected(tab.id)}
          >
            {tab.label}
          </button>
        ))}
      </div>
      {active && <div id={panelId} role="tabpanel" className="min-w-0">{active.render()}</div>}
    </div>
  );
}

const safeNormalize = (url: string) => {
  try {
    return normalizeURL(url);
  } catch {
    return url;
  }
};

/** Which sync method finite reads used against one relay, in plain language. */
function SyncMethod({ methods }: { methods: RelaySyncMethods | undefined }) {
  if (!methods || (!methods.negentropy && !methods.request)) {
    return methods?.supportsNegentropy === false
      ? <span className="badge badge-soft badge-sm badge-warning">No negentropy support</span>
      : <span className="badge badge-soft badge-sm badge-ghost">Not synced yet</span>;
  }
  if (!methods.request) return <span className="badge badge-soft badge-sm badge-success">Negentropy sync</span>;
  const label = methods.negentropy ? `Negentropy · ${methods.request} paginated fallback${methods.request === 1 ? "" : "s"}`
    : methods.supportsNegentropy === false ? "Paginated · no negentropy support"
    : "Paginated fallback";
  return <span className="badge badge-soft badge-sm badge-warning">{label}</span>;
}

function Relays({ urls, methods }: { urls: string[]; methods?: ReadonlyMap<string, RelaySyncMethods> }) {
  const statuses = use$(pool.status$);
  return (
    <section className="min-w-0">
      <ul className="divide-y divide-base-300">
        {urls.map((url) => {
          const normalized = safeNormalize(url);
          const connected = statuses?.[normalized]?.connected ?? statuses?.[url]?.connected ?? false;
          const StatusIcon = connected ? CircleCheck : CircleMinus;
          const label = connected ? "Connected" : "Disconnected";
          const relayMethods = methods?.get(normalized);
          return <li key={url} className="min-w-0 space-y-1 px-4 py-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="flex min-w-0 items-center gap-2">
                <RelayInfo url={url} identityOnly />
                <span className={`shrink-0 ${connected ? "text-success" : "text-base-content/60"}`} title={label}>
                  <StatusIcon size={16} aria-hidden="true" />
                  <span className="sr-only">{label}</span>
                </span>
              </span>
              {methods && <SyncMethod methods={relayMethods} />}
            </div>
            {relayMethods?.fallbackReasons.map((reason) => (
              <p key={reason} className="text-sm text-warning wrap-anywhere">Negentropy failed: {reason}</p>
            ))}
          </li>;
        })}
      </ul>
    </section>
  );
}

function SettledRelays({ urls$, coverage$ }: {
  urls$: Observable<string[]> | undefined;
  /** Finite read coverage, when these relays serve community data. */
  coverage$?: Observable<ReadonlyMap<string, ConcordPlaneSyncCoverage>>;
}) {
  const urls = use$(() => urls$?.pipe(settleRelayTargets), [urls$]);
  const methods = use$(() => coverage$?.pipe(
    throttleTime(250, asyncScheduler, { leading: true, trailing: true }),
    map((coverage) => summarizeRelaySyncMethods(coverage, safeNormalize)),
  ), [coverage$]);
  return urls?.length
    ? <Relays urls={urls} methods={coverage$ ? methods ?? new Map() : undefined} />
    : <p className="px-4 py-3 text-base-content/70">No relays.</p>;
}

type PrivateChannel = { name: string; accessible: boolean };

const SOURCE_LABELS: Record<string, string> = {
  Control: "Community settings", Membership: "Member list", rekey: "Key rotation",
  dissolved: "Dissolution notice", "channel-access": "Channel access", "channel-bootstrap": "Channel setup",
};

function CommunityActivity({ id, channelNames }: { id: string; channelNames: ReadonlyMap<string, string> }) {
  const client = useConcord();
  const activity = use$(() => syncActivity$(client, id), [client, id]);
  if (!activity?.events.length) return <p className="px-4 py-3 text-base-content/70">No recent activity.</p>;
  return (
    <section className="min-w-0">
      <ul className="divide-y divide-base-300">
        {activity.events.map(({ id, kind, observedAt, source }) => (
          <li key={`${source}:${id}:${observedAt}`} className="flex flex-wrap justify-between gap-x-3 px-4 py-2">
            <span className="min-w-0 wrap-anywhere">
              {channelNames.has(source) ? `#${channelNames.get(source)}` : SOURCE_LABELS[source] ?? "Other data"}
              <span className="text-base-content/70"> · {rumorKindLabel(kind)}</span>
            </span>
            <time className="tabular-nums" dateTime={new Date(observedAt).toISOString()}>{new Date(observedAt).toLocaleTimeString()}</time>
          </li>
        ))}
      </ul>
    </section>
  );
}

function PrivateChannels({ channels, statuses }: {
  channels: Map<string, PrivateChannel>;
  statuses: ReadonlyMap<string, ConcordPrivateChannelStatus> | undefined;
}) {
  if (!channels.size) return null;
  return (
    <section className="min-w-0">
      <ul className="divide-y divide-base-300">
        {[...channels].map(([channelId, channel]) => {
          const sync = statuses?.get(channelId);
          return (
            <li key={channelId} className="px-4 py-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="min-w-0 wrap-anywhere">{channel.name}</span>
                <span className="flex items-center gap-2">
                  {sync && <span className="text-sm text-base-content/70 tabular-nums">Epoch {sync.epoch}</span>}
                  {sync ? <Status status={sync} /> : <span className="badge badge-ghost badge-sm">
                    {channel.accessible ? "Waiting" : "No access"}
                  </span>}
                </span>
              </div>
              {sync?.error && <p role="alert" className="text-sm text-error wrap-anywhere">{sync.error}</p>}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

// Finite reads describe this client's local acquisition only: "Read finished" is never
// "fully synchronized" (the SDK makes no network-completeness claim).
const READ_LABELS: Record<ConcordChannelSyncStatus["current"], string> = {
  disabled: "Off", idle: "Idle", queued: "Queued", running: "Reading", settled: "Read finished", incomplete: "Incomplete",
};
const LIVE_LABELS: Record<ConcordChannelSyncStatus["live"], string> = {
  disabled: "Off", selected: "Selected", opened: "Subscription open", stopped: "Stopped",
};

function Lane({ label, value, warn }: { label: string; value: string; warn: boolean }) {
  return (
    <span className="whitespace-nowrap">
      <span className="text-base-content/70">{label}: </span>
      {warn ? <span className="badge badge-soft badge-warning badge-sm">{value}</span> : value}
      {(value === "Reading") && <Loader2 size={12} className="inline ml-1 motion-safe:animate-spin" aria-hidden="true" />}
    </span>
  );
}

/** One channel's effective sync policy and acquisition activity. Observing only: never calls setSync. */
function ChannelSyncRow({ channel, name }: { channel: ConcordChannel; name: string }) {
  const status = use$(channel.syncStatus$);
  return (
    <li className="px-4 py-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="min-w-0 wrap-anywhere">#{name}</span>
        {status?.policy.priority === "foreground"
          ? <span className="badge badge-soft badge-info badge-sm" title="Current catch-up runs ahead of background channels">Foreground</span>
          : status && <span className="text-sm text-base-content/70">Background</span>}
      </div>
      {status ? (
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-sm mt-0.5">
          <Lane label="Current" value={READ_LABELS[status.current]} warn={status.current === "incomplete"} />
          <Lane label="Live" value={LIVE_LABELS[status.live]} warn={status.live === "stopped"} />
          <Lane label="History" value={READ_LABELS[status.history]} warn={status.history === "incomplete"} />
          {status.gaps && <span className="badge badge-soft badge-warning badge-sm" title="Catch-up is off, or a read or gap could not be reconciled">May have gaps</span>}
        </div>
      ) : <p className="text-sm text-base-content/70">No status yet.</p>}
    </li>
  );
}

export function ChannelSync({ community, names }: { community: ConcordCommunity; names: ReadonlyMap<string, string> }) {
  const channels = use$(community.channels$);
  if (!channels?.length) return <p className="px-4 py-3 text-base-content/70">No readable channels.</p>;
  return (
    <section className="min-w-0">
      <ul className="divide-y divide-base-300">
        {channels.map((channel) => <ChannelSyncRow key={channel.id} channel={channel} name={names.get(channel.id) ?? "unknown"} />)}
      </ul>
    </section>
  );
}

function privateChannelsOf(community: ConcordCommunity, views: ReturnType<typeof useChannelViews>) {
  const channels = new Map<string, PrivateChannel>(
    community.material.channels.map(({ id, name }) => [id, { name, accessible: true }]),
  );
  for (const channel of views ?? []) {
    if (channel.private && !channel.deleted) channels.set(channel.channel_id, channel);
    if (channel.deleted) channels.delete(channel.channel_id);
  }
  return channels;
}

function useChannelViews(community: ConcordCommunity | undefined) {
  return use$(() => community?.channelViews$.pipe(
    settleEmpty((views) => !views.some((channel) => channel.private && !channel.deleted)),
  ), [community]);
}

function useThrottledCoverage(community: ConcordCommunity | undefined) {
  return use$(() => community?.syncCoverage$.pipe(
    throttleTime(250, asyncScheduler, { leading: true, trailing: true }),
  ), [community]);
}

/** Page heading shared by every synchronization page. */
function PageHeader({ title, children }: { title: ReactNode; children?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 border-b border-base-300 px-4 py-3">
      <h2 className="min-w-0 text-xl font-semibold wrap-anywhere">{title}</h2>
      {children && <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-base-content/70">{children}</div>}
    </div>
  );
}

function CommunityPage({ id }: { id: string }) {
  const community = useCommunity(id);
  const metadata = use$(community?.metadata$);
  const views = useChannelViews(community);
  const status = use$(community?.status$);
  const privateStatus = use$(community?.privateChannelStatus$);
  const material = community?.material;
  const labels = useMemo(
    () => material ? planeLabels(material, views ?? []) : new Map<string, PlaneLabel>(),
    [material, views],
  );
  const channelNames = useMemo(() => {
    const names = new Map<string, string>(material?.channels.map(({ id, name }) => [id, name]));
    for (const channel of views ?? []) names.set(channel.channel_id, channel.name);
    return names;
  }, [material, views]);
  if (!community) return <p className="px-4 py-3 text-base-content/70">This community is no longer synchronized.</p>;
  const historyEnabled = activeConcordAutomation.historySync === "background";

  const publicCount = views?.filter((channel) => !channel.private && !channel.deleted).length ?? 0;
  const privateChannels = privateChannelsOf(community, views);
  const privateLive = [...privateChannels.keys()].filter((channelId) => privateStatus?.get(channelId)?.phase === "live").length;
  const privateFailed = [...privateChannels.keys()].filter((channelId) => {
    const sync = privateStatus?.get(channelId);
    return !!sync && (!!sync.error || sync.phase === "error");
  }).length;

  return (
    <div>
      <PageHeader title={metadata?.name ?? community.material.name}>
        {publicCount > 0 && <span className="tabular-nums">{publicCount} public {publicCount === 1 ? "channel" : "channels"}</span>}
        {privateChannels.size > 0 && <span className="tabular-nums">{privateLive}/{privateChannels.size} private live</span>}
        {privateFailed > 0 && <span className="badge badge-soft badge-error">{privateFailed} private failed</span>}
        {status && <>
          <span className="tabular-nums">Epoch {status.epoch}</span>
          <Status status={status} />
        </>}
      </PageHeader>
      {status?.error && <p role="alert" className="border-b border-base-300 bg-error/10 px-4 py-2 text-error wrap-anywhere">{status.error}</p>}
      <Tabs key={id} tabs={[
        { id: "current", label: <><Database size={16} /> Current</>, render: () => <ConcordDataCoverage community={community} lane="current" historyEnabled={historyEnabled} labels={labels} /> },
        { id: "channels", label: <><Hash size={16} /> Channels</>, render: () => <ChannelSync community={community} names={channelNames} /> },
        { id: "history", label: <><History size={16} /> History</>, render: () => <ConcordDataCoverage community={community} lane="history" historyEnabled={historyEnabled} labels={labels} /> },
        ...privateChannels.size ? [{ id: "private", label: <><Lock size={16} /> Private channels</>, render: () => <PrivateChannels channels={privateChannels} statuses={privateStatus} /> }] : [],
        { id: "relays", label: <><Radio size={16} /> Relays</>, render: () => <SettledRelays urls$={community.relays$} coverage$={community.syncCoverage$} /> },
        { id: "activity", label: <><Activity size={16} /> Recent activity</>, render: () => <CommunityActivity id={id} channelNames={channelNames} /> },
      ]} />
    </div>
  );
}

function useDirectInviteStatus() {
  const client = useConcord();
  const phase = use$(client.phase$);
  const invites = use$(client.directInvites$);
  const receiver = client.giftWrapReceiver;
  const lifecycle = use$(receiver?.lifecycle$);
  const watching = lifecycle === "running";
  const label = watching ? "Listening"
    : !activeConcordAutomation.watchDirectInvites ? "Off"
    : phase === "starting" ? "Starting" : "Stopped";
  return { receiver, count: invites?.invites.length ?? 0, watching, label };
}

function DirectInvitesPage() {
  const { receiver, count, watching, label } = useDirectInviteStatus();
  return (
    <div>
      <PageHeader title="Direct invites">
        {count > 0 && <span className="tabular-nums">{count} {count === 1 ? "invite" : "invites"}</span>}
        <span className={`badge badge-soft ${watching ? "badge-success" : "badge-ghost"}`}>{label}</span>
      </PageHeader>
      <Tabs tabs={[{ id: "relays", label: <><Radio size={16} /> Relays</>, render: () => <SettledRelays urls$={receiver?.readRelays$} /> }]} />
    </div>
  );
}

function OverviewPage({ ids }: { ids: readonly string[] }) {
  const client = useConcord();
  const status = use$(client.status$);
  const list = use$(() => client.memberships$.pipe(map(({ knowledge, locked, pending }) => ({ knowledge, locked, pending }))), [client]);
  const dirty = use$(client.communityListDirty$);
  const listStatus = list?.locked ? "Decryption pending"
    : list?.knowledge === "complete" || list?.knowledge === "confirmed-empty" ? "Checked"
    : list?.knowledge === "partial" ? "Partially restored"
    : status?.phase === "ready" ? "Relay copy unconfirmed" : "Looking up";
  const communityCount = ids.length;
  const liveCount = status?.live ?? 0;
  const lookingUpList = !list?.locked && (!list || list.knowledge === "unknown") && status?.phase !== "ready";
  const pending = !!dirty || !!list?.pending;

  return (
    <div>
      <PageHeader title="Overview" />
      <section className="space-y-3 border-b border-base-300 px-4 py-3">
        <div role="status" className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
          <h3 className="font-semibold">Community list</h3>
          <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span className="flex items-center gap-1.5 text-base-content/70">
              {lookingUpList && <Loader2 size={14} className="text-info motion-safe:animate-spin" aria-hidden="true" />}
              {listStatus}
            </span>
            {pending && <span className="badge badge-warning badge-soft badge-sm">Changes pending</span>}
            <CommunityListSyncStatus pending={pending} />
          </span>
        </div>
        {communityCount > 0 && <div className="flex items-center gap-3">
          <progress
            className="progress progress-primary w-full"
            value={liveCount}
            max={communityCount}
            aria-label="Communities ready for live sync"
          />
          <span className="shrink-0 text-base-content/70 tabular-nums">{liveCount}/{communityCount} live</span>
        </div>}
      </section>
    </div>
  );
}

const navItemClass = (active: boolean) =>
  `btn btn-ghost h-auto min-h-10 w-full flex-col items-stretch gap-1 py-2 text-left font-medium max-md:w-auto max-md:shrink-0 ${active ? "btn-active" : ""}`;

function NavItem({ active, onClick, icon, label, children }: {
  active: boolean;
  onClick: () => void;
  icon?: ReactNode;
  label: ReactNode;
  children?: ReactNode;
}) {
  return (
    <button type="button" className={navItemClass(active)} aria-current={active ? "page" : undefined} onClick={onClick}>
      <span className="flex min-w-0 items-center gap-2.5">
        {icon}
        <span className="min-w-0 truncate">{label}</span>
      </span>
      {children}
    </button>
  );
}

/** Community name with its live status and finite read progress underneath. */
function CommunityNavItem({ id, active, onClick }: { id: string; active: boolean; onClick: () => void }) {
  const community = useCommunity(id);
  const metadata = use$(community?.metadata$);
  const status = use$(community?.status$);
  const coverage = useThrottledCoverage(community);
  const current = summarizeSyncCoverage(coverage ?? new Map(), "current");
  const history = summarizeSyncCoverage(coverage ?? new Map(), "history");
  const total = current.total + history.total;
  const settled = total - current.syncing - history.syncing;
  const failed = current.error + history.error;
  const name = metadata?.name ?? community?.material.name ?? "Community";
  return (
    <NavItem active={active} onClick={onClick} label={name}>
      <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-sm font-normal">
        {status && <Status status={status} />}
        {total > 0 && <span className="text-base-content/70 tabular-nums">{settled}/{total} reads</span>}
        {failed > 0 && <span className="text-warning tabular-nums">{failed} failed</span>}
      </span>
      {total > 0 && settled < total && <progress
        className="progress progress-info h-1 w-full"
        value={settled}
        max={total}
        aria-label={`${name} read progress`}
      />}
    </NavItem>
  );
}

function DirectInvitesNavItem({ active, onClick }: { active: boolean; onClick: () => void }) {
  const { count, watching, label } = useDirectInviteStatus();
  return (
    <NavItem active={active} onClick={onClick} icon={<Inbox size={18} />} label="Direct invites">
      <span className="flex items-center gap-2 text-sm font-normal">
        <span className={`badge badge-soft badge-sm ${watching ? "badge-success" : "badge-ghost"}`}>{label}</span>
        {count > 0 && <span className="text-base-content/70 tabular-nums">{count} {count === 1 ? "invite" : "invites"}</span>}
      </span>
    </NavItem>
  );
}

const SYNC_OVERVIEW = "overview";
const SYNC_DIRECT_INVITES = "invites";

export function SynchronizationView({ page, mobileNav, onSelectPage }: {
  page: string;
  mobileNav: ReactNode;
  onSelectPage: (page: string) => void;
}) {
  const client = useConcord();
  const ids = use$(() => client.communities$.pipe(
    map((states) => states.map(({ material }) => material.community_id)),
    distinctUntilChanged((a, b) => a.length === b.length && a.every((id, index) => id === b[index])),
  ), [client]) ?? [];
  const selected = page === SYNC_DIRECT_INVITES || ids.includes(page) ? page : SYNC_OVERVIEW;

  return (
    <div className="flex min-w-0 flex-1 bg-base-100 max-md:flex-col">
      <nav className="flex w-64 shrink-0 flex-col gap-0.5 overflow-y-auto bg-base-200 p-3 max-md:safe-topnav max-md:w-full max-md:flex-row max-md:items-center max-md:gap-1 max-md:overflow-x-auto max-md:overflow-y-hidden max-md:border-b max-md:border-base-300">
        {mobileNav}
        <div className="px-2 pt-1.5 pb-3 text-[11px] font-bold uppercase tracking-wide text-base-content/60 max-md:hidden">
          Synchronization
        </div>
        <NavItem active={selected === SYNC_OVERVIEW} onClick={() => onSelectPage(SYNC_OVERVIEW)} icon={<Gauge size={18} />} label="Overview" />
        <DirectInvitesNavItem active={selected === SYNC_DIRECT_INVITES} onClick={() => onSelectPage(SYNC_DIRECT_INVITES)} />
        {ids.length > 0 && <div className="px-2 pt-4 pb-1 text-[11px] font-bold uppercase tracking-wide text-base-content/50 max-md:hidden">
          Communities
        </div>}
        {ids.map((id) => (
          <CommunityNavItem key={id} id={id} active={selected === id} onClick={() => onSelectPage(id)} />
        ))}
      </nav>
      <div className="relative min-w-0 flex-1 overflow-y-auto">
        {selected === SYNC_OVERVIEW ? <OverviewPage ids={ids} />
          : selected === SYNC_DIRECT_INVITES ? <DirectInvitesPage />
          : <CommunityPage key={selected} id={selected} />}
      </div>
    </div>
  );
}
