// Discover card signals, read without joining (community discovery plan §5).
//
// Activity: the newest kind-1059 wrap on a community's stream addresses, from
// its own (filtered, capped) relays. Concord wraps are not timestamp-fuzzed,
// so that `created_at` is a real "last active" time. Probes are collected for
// `batchMs`, grouped by relay set into one-shot REQs of at most 16 filters,
// and the result is cached in memory by `cid:epoch` for `ttlMs`. Nothing is
// persisted, and the wraps never reach the shared EventStore: the request is
// made with `eventStore: null` and only `created_at` is read from each event.
//
// Probes reveal interest in a community's addresses to its relays, so callers
// probe only cards that are visible (see `useCardActivity`). A probe whose
// subscribers all leave before its batch is sent is dropped.
//
// Slice 7 adds the channel peek here; its public channel ids then extend the
// authors via `streamAuthors(bundle, publicIds)`.
import { Observable, catchError, defer, EMPTY, lastValueFrom, toArray } from "rxjs";
import type { Filter, NostrEvent } from "applesauce-core/helpers";
import { STOCK_RELAYS, filterRelays } from "@applesauce/concord/helpers";
import type { InviteBundle } from "@applesauce/concord";
import { activityBatches, activityByCommunity, streamAuthors, type ActivityTarget } from "../helpers/discover";
import { CARD_HINT_LIMIT } from "./invite-bundles";
import { pool } from "../nostr";

/** How long probes are collected before one round of REQs is sent. */
export const ACTIVITY_BATCH_MS = 300;
/** How long a probe result is reused. */
export const ACTIVITY_TTL_MS = 5 * 60 * 1000;
/** Whole-request timeout per REQ. */
export const ACTIVITY_TIMEOUT_MS = 10_000;
/** Results kept; the oldest are evicted first. */
export const ACTIVITY_CACHE_LIMIT = 500;

/** The newest wrap time (Unix seconds), or `null` when the relays hold none. */
export type Activity = number | null;

/** What a card needs for its signals. */
export type SignalCard = { cid: string; bundle: Pick<InviteBundle, "community_id" | "community_root" | "root_epoch" | "control_pk" | "channels" | "relays"> };

export interface DiscoverSignalDeps {
  pool: {
    request: (relays: string[], filters: Filter[], opts: { timeout: number; eventStore: null }) => Observable<NostrEvent>;
  };
  /** Unix seconds. */
  now: () => number;
  /** Milliseconds, for the cache TTL. */
  clock?: () => number;
  batchMs?: number;
  ttlMs?: number;
  timeoutMs?: number;
}

/** The relays a community is probed on: its own, filtered and capped like card hints, else stock relays. */
export function activityRelays(relays: readonly string[] | undefined): string[] {
  const own = filterRelays(Array.isArray(relays) ? [...relays] : []).slice(0, CARD_HINT_LIMIT);
  return own.length ? own : STOCK_RELAYS;
}

type Probe = {
  target: ActivityTarget;
  subscribers: Set<{ next: (value: Activity) => void; complete: () => void }>;
  sent: boolean;
};

export function createDiscoverSignals(deps: DiscoverSignalDeps) {
  const batchMs = deps.batchMs ?? ACTIVITY_BATCH_MS;
  const ttlMs = deps.ttlMs ?? ACTIVITY_TTL_MS;
  const timeoutMs = deps.timeoutMs ?? ACTIVITY_TIMEOUT_MS;
  const clock = deps.clock ?? Date.now;

  const cache = new Map<string, { value: Activity; at: number }>();
  /** Probes queued or in flight, by cache key. */
  const probes = new Map<string, Probe>();
  let timer: ReturnType<typeof setTimeout> | undefined;

  function settle(key: string, value: Activity | undefined) {
    const probe = probes.get(key);
    probes.delete(key);
    if (value !== undefined) {
      cache.delete(key);
      cache.set(key, { value, at: clock() });
      while (cache.size > ACTIVITY_CACHE_LIMIT) cache.delete(cache.keys().next().value!);
    }
    for (const subscriber of probe?.subscribers ?? []) {
      if (value !== undefined) subscriber.next(value);
      subscriber.complete();
    }
  }

  async function flush() {
    timer = undefined;
    const queued = [...probes.values()].filter((probe) => !probe.sent);
    for (const probe of queued) probe.sent = true;
    const targets = queued.map((probe) => probe.target);
    const now = deps.now();
    const batches = activityBatches(targets, now);
    const batched = new Set(batches.flatMap((batch) => batch.cids));
    // Nothing to ask for (no relays or no addresses): unknown, not cached.
    for (const target of targets) if (!batched.has(target.cid)) settle(target.cid, undefined);

    await Promise.all(batches.map(async (batch) => {
      let failed = false;
      // Keep what arrived before a stalled relay times out. Only the time of each wrap is kept.
      const events = await lastValueFrom(
        defer(() => deps.pool.request(batch.relays, batch.filters, { timeout: timeoutMs, eventStore: null })).pipe(
          catchError(() => { failed = true; return EMPTY; }),
          toArray(),
        ),
      ).then((list) => list.map(({ kind, pubkey, created_at }) => ({ kind, pubkey, created_at })));
      const inBatch = targets.filter((target) => batch.cids.includes(target.cid));
      const newest = activityByCommunity(inBatch, events, now);
      for (const { cid } of inBatch) {
        const value = newest.get(cid);
        // A failed request that found nothing says nothing: leave it unknown and retry later.
        settle(cid, value ?? (failed ? undefined : null));
      }
    }));
  }

  /**
   * The newest wrap time on `card`'s stream addresses. Emits once (from the
   * cache or after its batch) and completes; emits nothing when unknown.
   */
  function activity$(card: SignalCard): Observable<Activity> {
    return new Observable<Activity>((subscriber) => {
      const key = `${card.cid}:${card.bundle.root_epoch}`;
      const cached = cache.get(key);
      if (cached && clock() - cached.at < ttlMs) {
        subscriber.next(cached.value);
        subscriber.complete();
        return;
      }
      let probe = probes.get(key);
      if (!probe) {
        const target: ActivityTarget = {
          cid: key,
          relays: activityRelays(card.bundle.relays),
          authors: streamAuthors(card.bundle),
        };
        probe = { target, subscribers: new Set(), sent: false };
        probes.set(key, probe);
        timer ??= setTimeout(() => void flush(), batchMs);
      }
      const entry = probe;
      entry.subscribers.add(subscriber);
      return () => {
        entry.subscribers.delete(subscriber);
        // Nobody is looking any more and nothing was asked yet: ask nothing.
        if (!entry.sent && entry.subscribers.size === 0 && probes.get(key) === entry) probes.delete(key);
      };
    });
  }

  /** Test seam: drops cached results and queued probes. */
  function reset() {
    if (timer) clearTimeout(timer);
    timer = undefined;
    probes.clear();
    cache.clear();
  }

  return { activity$, reset };
}

const signals = createDiscoverSignals({
  pool,
  now: () => Math.floor(Date.now() / 1000),
});

/** The newest wrap time on a Discover card's community streams; see {@link createDiscoverSignals}. */
export const activity$ = signals.activity$;
