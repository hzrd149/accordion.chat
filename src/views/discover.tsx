import { memo, useCallback, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { useNavigate, useSearchParams } from "react-router";
import { use$, useActiveAccount } from "applesauce-react/hooks";
import { Compass, Search } from "lucide-react";
import { useDiscover } from "../hooks/use-discover";
import { useDiscoverGlobalAck } from "../hooks/use-discover-global-ack";
import { useAutoPage } from "../hooks/use-auto-page";
import { useCardSignals, useInView } from "../hooks/use-card-activity";
import { getDiscoverGlobalAck, setDiscoverGlobalAck } from "../services/discover-prefs";
import type { DiscoverCard, DiscoverScope } from "../services/discover";
import { ensureSocialGraph, isInNetwork, socialGraph$, socialGraphStatus$ } from "../services/social-graph";
import { filterDiscoverCards, formatAge, localInviteLink, outsideNetworkGraph } from "../helpers/discover";
import { ConfirmModal, JoinModal } from "../components/modals";
import { CommunityInitials } from "../components/InviteCard";
import { UserAvatar, UserName } from "../components/User";

const CARD_FRAME =
  "flex flex-col gap-3 p-4 rounded-box border border-base-300 bg-base-200 text-left min-w-0";

/**
 * The Discover page (`/discover`): public community listings as a card grid,
 * with client-side search and a Network / Global scope. Global needs a
 * one-time acknowledgment; only then does `?scope=global` stick in the URL.
 * Cards open the local Join modal (never the listed link's own host).
 */
export function DiscoverView({ mobileNav }: { mobileNav: ReactNode }) {
  const navigate = useNavigate();
  const viewer = useActiveAccount()?.pubkey;
  const [searchParams, setSearchParams] = useSearchParams();
  const acknowledged = useDiscoverGlobalAck();
  const wantsGlobal = searchParams.get("scope") === "global";
  const scope: DiscoverScope = wantsGlobal && acknowledged ? "global" : "network";
  const [asking, setAsking] = useState(false);
  const warning = asking || (wantsGlobal && !acknowledged);
  const [query, setQuery] = useState("");
  const [joinLink, setJoinLink] = useState<string | null>(null);

  const { cards, pending, loading, exhausted, graphLoading, graphError, loadOlder } = useDiscover(scope);
  const shown = filterDiscoverCards(cards, query);

  // Global cards from outside the viewer's network carry a tag; only once the graph is complete.
  const network = outsideNetworkGraph(scope, viewer, use$(socialGraph$), use$(socialGraphStatus$));
  useEffect(() => {
    if (scope === "global" && viewer) void ensureSocialGraph(viewer);
  }, [scope, viewer]);

  function setScope(next: DiscoverScope) {
    setSearchParams((previous) => {
      const params = new URLSearchParams(previous);
      if (next === "global") params.set("scope", "global");
      else params.delete("scope");
      return params;
    }, { replace: true });
  }
  function chooseGlobal() {
    if (acknowledged) setScope("global");
    else setAsking(true);
  }

  // Infinite scroll, re-armed whenever the feed changes; a search pages only a few steps per query.
  const { scroller, sentinel } = useAutoPage({
    loadOlder, loading, exhausted, query: query.trim(), rearm: `${cards.length}:${shown.length}:${pending}`,
  });

  const openCard = useCallback((card: DiscoverCard) => {
    if (card.joined) navigate(`/c/${card.cid}`);
    else setJoinLink(localInviteLink(card.link));
  }, [navigate]);

  const empty = cards.length === 0 && pending === 0 && !loading && !(scope === "network" && graphLoading);

  return (
    <div className="flex-1 flex flex-col min-w-0 bg-base-100">
      <div className="h-12 safe-topbar flex items-center px-4 gap-2 border-b border-base-300 shadow-sm shrink-0">
        {mobileNav}
        <Compass size={20} className="text-base-content/60" aria-hidden="true" />
        <h1 className="font-semibold text-base-content">Discover</h1>
      </div>

      <div ref={scroller} className="flex-1 overflow-y-auto p-4 md:p-6">
        <div className="flex flex-wrap items-center gap-3 mb-4">
          <label className="input flex-1 min-w-48">
            <Search size={18} className="opacity-60" aria-hidden="true" />
            <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search" aria-label="Search communities" />
          </label>
          <div className="join" role="group" aria-label="Scope">
            <button type="button" className={`btn join-item ${scope === "network" ? "btn-primary" : ""}`}
              aria-pressed={scope === "network"} onClick={() => setScope("network")}>
              Network
            </button>
            <button type="button" className={`btn join-item ${scope === "global" ? "btn-primary" : ""}`}
              aria-pressed={scope === "global"} onClick={chooseGlobal}>
              Global
            </button>
          </div>
        </div>

        {scope === "network" && graphError ? (
          <div role="status" className="flex flex-wrap items-center gap-3 mb-4 text-sm text-base-content/70">
            Network unavailable
            <button type="button" className="btn" onClick={chooseGlobal}>Show Global</button>
          </div>
        ) : scope === "network" && graphLoading && (
          <div role="status" className="flex items-center gap-2 mb-4 text-sm text-base-content/60">
            <span className="loading loading-spinner loading-xs" aria-hidden="true" />
            Loading your network…
          </div>
        )}

        {empty ? (
          !(scope === "network" && graphError) && (
            <div className="flex flex-col items-center gap-3 py-16 text-center text-base-content/60">
              <Compass size={44} aria-hidden="true" />
              <div className="font-bold text-base-content">No communities yet</div>
              {scope === "network" && <button type="button" className="btn" onClick={chooseGlobal}>Show Global</button>}
            </div>
          )
        ) : (
          <>
            {query && shown.length === 0 && pending === 0 && (
              <div className="py-10 text-center text-base-content/60">No matches</div>
            )}
            <div className="grid grid-cols-[repeat(auto-fill,minmax(260px,1fr))] gap-4">
              {shown.map((card) => (
                <DiscoverCardButton
                  key={card.key}
                  card={card}
                  outside={network ? !isInNetwork(network, card.sharer) : false}
                  onOpen={openCard}
                />
              ))}
              {Array.from({ length: pending }, (_, index) => <DiscoverCardSkeleton key={`pending-${index}`} />)}
            </div>
          </>
        )}

        <div ref={sentinel} className="h-px" aria-hidden="true" />
        {loading && (
          <div className="flex justify-center py-6" role="status" aria-label="Loading">
            <span className="loading loading-spinner" aria-hidden="true" />
          </div>
        )}
      </div>

      {warning && (
        <ConfirmModal
          title="Show everyone's listings?"
          body="Listings from outside your network may be spam or scams."
          confirmLabel="Show all"
          onConfirm={() => {
            setDiscoverGlobalAck(true);
            setScope("global");
          }}
          onClose={() => {
            setAsking(false);
            // Read afresh: "Show all" acknowledges just before this runs.
            if (!getDiscoverGlobalAck()) setScope("network");
          }}
        />
      )}
      {joinLink !== null && (
        <JoinModal
          key={joinLink}
          initialLink={joinLink}
          onClose={() => setJoinLink(null)}
          onJoined={(id) => navigate(`/c/${id}`)}
          onPreview={(id) => navigate(`/c/${id}`)}
        />
      )}
    </div>
  );
}

const DiscoverCardButton = memo(function DiscoverCardButton({ card, outside, onOpen }: {
  card: DiscoverCard;
  outside: boolean;
  onOpen: (card: DiscoverCard) => void;
}) {
  const { bundle, sharer, joined } = card;
  const ref = useRef<HTMLButtonElement>(null);
  const { activity, channels } = useCardSignals(card, useInView(ref));
  return (
    <button
      ref={ref}
      type="button"
      className={`${CARD_FRAME} cursor-pointer transition-colors hover:border-primary focus-visible:outline-2 focus-visible:outline-primary`}
      onClick={() => onOpen(card)}
      aria-label={`${joined ? "Open" : "View"} ${bundle.name.slice(0, 64)}`}
      data-discover-card
    >
      <div className="flex items-center gap-3 min-w-0 w-full">
        <CommunityInitials name={bundle.name} />
        <div className="min-w-0 flex-1">
          <div className="font-semibold truncate">{bundle.name}</div>
          <div className="text-xs text-base-content/70 flex items-center gap-1.5 min-w-0" title="Listed by">
            <UserAvatar pubkey={sharer} className="w-4 h-4 shrink-0" />
            <span className="truncate"><UserName pubkey={sharer} /></span>
          </div>
        </div>
      </div>
      {bundle.description && (
        <p className="text-sm text-base-content/80 line-clamp-3 break-words w-full">{bundle.description}</p>
      )}
      {/* Badges flag exceptions; signals are quiet text, hidden until known. */}
      {(joined || outside || typeof activity === "number" || channels !== undefined) && (
        <div className="mt-auto flex flex-wrap items-center gap-2 text-xs">
          {joined && <span className="badge badge-soft badge-success">Joined</span>}
          {outside && <span className="badge badge-soft badge-warning">Outside your network</span>}
          {typeof activity === "number" && <ActiveAgo at={activity} />}
          {channels !== undefined && (
            <span className="text-base-content/60">{channels} {channels === 1 ? "channel" : "channels"}</span>
          )}
        </div>
      )}
    </button>
  );
});

/** How often "Active X ago" re-reads the clock; its coarsest unit is a minute. */
const AGO_TICK_MS = 60_000;

function ActiveAgo({ at }: { at: number }) {
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    // A new answer re-reads the clock at once; then it ticks every minute.
    setNow(Math.floor(Date.now() / 1000));
    const timer = setInterval(() => setNow(Math.floor(Date.now() / 1000)), AGO_TICK_MS);
    return () => clearInterval(timer);
  }, [at]);
  return (
    <span className="text-base-content/60" title={new Date(at * 1000).toLocaleString()}>
      Active {formatAge(Math.max(0, now - at))} ago
    </span>
  );
}

function DiscoverCardSkeleton() {
  return (
    <div className={CARD_FRAME} aria-busy="true" data-discover-skeleton>
      <div className="flex items-center gap-3">
        <div className="skeleton size-12 shrink-0 rounded-2xl" />
        <div className="flex-1 space-y-2">
          <div className="skeleton h-4 w-2/3" />
          <div className="skeleton h-3 w-1/3" />
        </div>
      </div>
      <div className="skeleton h-3 w-full" />
      <div className="skeleton h-3 w-4/5" />
    </div>
  );
}
