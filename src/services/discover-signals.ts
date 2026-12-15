// Discover card signals, read without joining (community discovery plan §5).
//
// Activity: the newest kind-1059 wrap on a community's stream addresses, from
// its own (filtered, capped) relays. Concord wraps are not timestamp-fuzzed,
// so that `created_at` is a real "last active" time. Probes are collected for
// `batchMs`, grouped per relay into one-shot REQs of at most 10 filters (the
// newest answer across a community's relays wins), and the result is cached in
// memory by `cid:epoch` for `ttlMs`. A probe that learns nothing (every relay
// failed) is not cached; the next probe of that key waits out an exponential
// backoff first, so re-subscribing cannot storm the relays. Nothing is
// persisted, and the wraps never reach the shared EventStore: the request is
// made with `eventStore: null` and only `created_at` is read from each event.
//
// Probes reveal interest in a community's addresses to its relays, so callers
// probe only cards that are visible (see `useCardActivity`). A probe whose
// subscribers all leave before its batch is sent is dropped.
//
// Once the channel peek (services/channel-peek.ts) knows a community's public
// channels, the card probes again with `publicIds`: the public channel
// addresses join the others, guestbook included, so join activity still
// counts.
//
// Activity is an unauthenticated hint. Every address probed here is derived
// from material in the public link (`community_root`, the bundle's channel
// keys) or, for the control address, publishable by anyone, and only the outer
// wrap is read, never the sealed author. So anyone holding the link can make a
// card look "Active 1m ago"; future-dated wraps are ignored, nothing more.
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
/** The first wait before re-probing a key whose probe learned nothing; it doubles per failure. */
export const ACTIVITY_RETRY_MS = 30_000;
/** The longest such wait. */
export const ACTIVITY_RETRY_MAX_MS = ACTIVITY_TTL_MS;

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
  retryMs?: number;
}

/** The relays a community is probed on: its own, filtered and capped like card hints, else stock relays. */
export function activityRelays(relays: readonly string[] | undefined): string[] {
  const own = filterRelays(Array.isArray(relays) ? [...relays] : []).slice(0, CARD_HINT_LIMIT);
  return own.length ? own : STOCK_RELAYS;
}

/** The cache key of a probe: `cid:epoch`, plus `:channels` once the peek's public ids refine it. */
export function activityKey(card: SignalCard, publicIds?: readonly string[]): string {
  return `${card.cid}:${card.bundle.root_epoch}${publicIds ? ":channels" : ""}`;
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
  const retryMs = deps.retryMs ?? ACTIVITY_RETRY_MS;
  const clock = deps.clock ?? Date.now;

  const cache = new Map<string, { value: Activity; at: number }>();
  /** Keys whose last probe learned nothing: how often in a row, and when the next may be sent. */
  const failures = new Map<string, { count: number; until: number }>();
  /** Probes queued or in flight, by cache key. */
  const probes = new Map<string, Probe>();
  let timer: ReturnType<typeof setTimeout> | undefined;

  function remember<V>(map: Map<string, V>, key: string, value: V) {
    map.delete(key);
    map.set(key, value);
    while (map.size > ACTIVITY_CACHE_LIMIT) map.delete(map.keys().next().value!);
  }

  /** Settle `probe`, unless it already was (a newer probe of its key is left alone). */
  function settle(probe: Probe, value: Activity | undefined) {
    const key = probe.target.cid;
    if (probes.get(key) !== probe) return;
    probes.delete(key);
    if (value !== undefined) {
      failures.delete(key);
      remember(cache, key, { value, at: clock() });
    } else {
      const count = (failures.get(key)?.count ?? 0) + 1;
      const wait = Math.min(retryMs * 2 ** (count - 1), ACTIVITY_RETRY_MAX_MS);
      remember(failures, key, { count, until: clock() + wait });
    }
    for (const subscriber of probe.subscribers) {
      if (value !== undefined) subscriber.next(value);
      subscriber.complete();
    }
  }

  async function flush() {
    timer = undefined;
    const queued = [...probes.values()].filter((probe) => !probe.sent);
    for (const probe of queued) probe.sent = true;
    try {
      await ask(queued);
    } finally {
      // Whatever a throw left unsettled learned nothing; sent probes are never asked again.
      for (const probe of queued) settle(probe, undefined);
    }
  }

  async function ask(queued: Probe[]) {
    const targets = queued.map((probe) => probe.target);
    const now = deps.now();
    const batches = activityBatches(targets, now);
    // Per community: REQs still out, whether any relay answered, and the newest wrap so far.
    const tally = new Map<string, { pending: number; answered: boolean; newest?: number }>();
    for (const batch of batches) {
      for (const cid of batch.cids) {
        const entry = tally.get(cid) ?? { pending: 0, answered: false };
        entry.pending++;
        tally.set(cid, entry);
      }
    }
    // Nothing to ask for (no relays or no addresses): unknown, not cached.
    for (const probe of queued) if (!tally.has(probe.target.cid)) settle(probe, undefined);
    const byKey = new Map(queued.map((probe) => [probe.target.cid, probe]));

    await Promise.allSettled(batches.map(async (batch) => {
      let failed = false;
      // Keep what arrived before a stalled relay times out. Only the time of each wrap is kept.
      const events = await lastValueFrom(
        defer(() => deps.pool.request([batch.relay], batch.filters, { timeout: timeoutMs, eventStore: null })).pipe(
          catchError(() => { failed = true; return EMPTY; }),
          toArray(),
        ),
      ).then((list) => list.map(({ kind, pubkey, created_at }) => ({ kind, pubkey, created_at })));
      const inBatch = targets.filter((target) => batch.cids.includes(target.cid));
      const newest = activityByCommunity(inBatch, events, now);
      for (const { cid } of inBatch) {
        const entry = tally.get(cid)!;
        entry.pending--;
        if (!failed) entry.answered = true;
        const value = newest.get(cid);
        if (value !== undefined && value > (entry.newest ?? -Infinity)) entry.newest = value;
        // Null only when some relay answered; if every relay failed, the probe learned nothing.
        if (entry.pending === 0) settle(byKey.get(cid)!, entry.newest ?? (entry.answered ? null : undefined));
      }
    }));
  }

  /**
   * The newest wrap time on `card`'s stream addresses: with `publicIds`
   * (from the channel peek), its public channel addresses too, cached apart
   * from the bundle-only probe. Emits once (from the
   * cache or after its batch) and completes; completes without a value when
   * the probe learned nothing. Such a key is probed again only after its
   * backoff: a subscription made sooner waits for it (and asks nothing if it
   * unsubscribes first).
   */
  function activity$(card: SignalCard, publicIds?: readonly string[]): Observable<Activity> {
    return new Observable<Activity>((subscriber) => {
      const key = activityKey(card, publicIds);
      const cached = cache.get(key);
      if (cached && clock() - cached.at < ttlMs) {
        subscriber.next(cached.value);
        subscriber.complete();
        return;
      }
      let entry: Probe | undefined;
      const join = () => {
        let probe = probes.get(key);
        if (!probe) {
          const target: ActivityTarget = {
            cid: key,
            relays: activityRelays(card.bundle.relays),
            authors: streamAuthors(card.bundle, publicIds),
          };
          probe = { target, subscribers: new Set(), sent: false };
          probes.set(key, probe);
          timer ??= setTimeout(() => void flush().catch(() => undefined), batchMs);
        }
        entry = probe;
        entry.subscribers.add(subscriber);
      };
      const wait = (failures.get(key)?.until ?? 0) - clock();
      const backoff = wait > 0 ? setTimeout(join, wait) : undefined;
      if (!backoff) join();
      return () => {
        clearTimeout(backoff);
        if (!entry) return;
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
    failures.clear();
  }

  return { activity$, reset };
}

const signals = createDiscoverSignals({
  pool,
  now: () => Math.floor(Date.now() / 1000),
});

/** The newest wrap time on a Discover card's community streams; see {@link createDiscoverSignals}. */
export const activity$ = signals.activity$;
