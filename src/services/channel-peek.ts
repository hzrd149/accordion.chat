// Discover card channel counts, read without joining (community discovery plan §5).
//
// A cheap read-only peek, never a preview engine: one one-shot REQ for the
// community's Control Plane wraps, opened and folded with the public
// `@applesauce/concord/helpers` functions. The address is the bundle's
// `control_pk` (or, before the split, the `concord/control` group key's pk) and
// the read key is the `concord/control` conversation key derived from
// `community_root` at `root_epoch` (CORD-02 §5); `controlKeyFor` gives both.
// Each wrap must sit at that address with a valid outer signature before it is
// decoded (decodeWrap checks the seal and author binding). The fold's live
// channels give the count, its public ones the ids that refine the activity
// probe.
//
// It never signs, publishes or subscribes, and nothing reaches the shared
// EventStore (`eventStore: null`). Results live in memory only, by `cid:epoch`;
// decrypted control content is dropped as soon as it is folded. Peeks run one
// at a time, first come first served, each bounded by `timeoutMs`; a peek
// whose subscribers all leave before it starts is dropped. When a preview or
// joined engine already holds the community, its `channelViews$` answers.
//
// Like the bundle itself, a peek is not root-authenticated (see the preview
// handoff): it is a card hint, not an authority.
import { EMPTY, Observable, catchError, defaultIfEmpty, defer, filter, map, of, take, timeout, toArray } from "rxjs";
import type { Filter, NostrEvent } from "applesauce-core/helpers";
import { verifyEvent } from "applesauce-core/helpers";
import type { ChannelView, ConcordClient, InviteBundle } from "@applesauce/concord";
import { GIFT_WRAP_KIND, controlKeyFor, decodeWrap, foldControl } from "@applesauce/concord/helpers";
import type { DecodedEvent } from "@applesauce/concord";
import { previewMaterial } from "../helpers/preview-material";
import { activityRelays } from "./discover-signals";
import { getPreview } from "./community-preview";
import { concordClient$ } from "./concord";
import { pool } from "../nostr";

/** Whole-peek timeout, request and fold included. */
export const PEEK_TIMEOUT_MS = 12_000;
/** The REQ's own timeout, so wraps from answering relays are kept when another stalls. */
export const PEEK_REQUEST_TIMEOUT_MS = 10_000;
/** How long a peek result is reused. */
export const PEEK_TTL_MS = 10 * 60 * 1000;
/** Results kept; the oldest are evicted first. */
export const PEEK_CACHE_LIMIT = 200;

/** What a peek learns: how many live channels, and which are public. */
export interface ChannelPeek {
  count: number;
  publicIds: string[];
}

/** What a card needs for a peek: the whole bundle, since it is the read material. */
export type PeekCard = { cid: string; bundle: InviteBundle };

export interface ChannelPeekDeps {
  pool: {
    request: (relays: string[], filters: Filter[], opts: { timeout: number; eventStore: null }) => Observable<NostrEvent>;
  };
  /** The channel views of a preview or joined engine already holding `cid`, if any. */
  engineViews?: (cid: string) => Observable<ChannelView[]> | undefined;
  /** Milliseconds, for the cache TTL and the fold's clock. */
  clock?: () => number;
  timeoutMs?: number;
  requestTimeoutMs?: number;
  ttlMs?: number;
  /** Outer wrap signature check; injectable for tests. */
  verify?: (event: NostrEvent) => boolean;
}

/** Count live channels and collect the public ones. */
export function summarizeChannels(channels: readonly { channel_id: string; private: boolean; deleted?: boolean }[]): ChannelPeek {
  const live = channels.filter((channel) => !channel.deleted);
  return { count: live.length, publicIds: live.filter((channel) => !channel.private).map((channel) => channel.channel_id) };
}

/**
 * Open and fold a community's Control Plane wraps. Wraps not at the control
 * address, badly signed or undecodable are skipped; duplicates count once.
 */
export function foldControlWraps(
  bundle: InviteBundle,
  wraps: readonly NostrEvent[],
  nowMs: number,
  verify: (event: NostrEvent) => boolean = verifyEvent,
): ChannelPeek {
  const material = previewMaterial(bundle);
  const control = controlKeyFor(material);
  const seen = new Set<string>();
  const decoded: DecodedEvent[] = [];
  for (const wrap of wraps) {
    if (wrap.kind !== GIFT_WRAP_KIND || wrap.pubkey !== control.pk || seen.has(wrap.id)) continue;
    seen.add(wrap.id);
    if (!verify(wrap)) continue;
    const event = decodeWrap(wrap, control.convKey);
    if (event) decoded.push(event);
  }
  return summarizeChannels(foldControl(decoded, material, undefined, { nowMs }).channels);
}

type Job = {
  key: string;
  card: PeekCard;
  subscribers: Set<{ next: (value: ChannelPeek) => void; complete: () => void }>;
};

export function createChannelPeek(deps: ChannelPeekDeps) {
  const clock = deps.clock ?? Date.now;
  const timeoutMs = deps.timeoutMs ?? PEEK_TIMEOUT_MS;
  const requestTimeoutMs = deps.requestTimeoutMs ?? PEEK_REQUEST_TIMEOUT_MS;
  const ttlMs = deps.ttlMs ?? PEEK_TTL_MS;
  const verify = deps.verify ?? verifyEvent;

  const cache = new Map<string, { value: ChannelPeek; at: number }>();
  /** Waiting peeks, oldest first, by key. */
  const queue = new Map<string, Job>();
  /** The peek being read, if any. */
  let running: Job | undefined;

  /** One peek: the REQ and the fold. Unsubscribing (the timeout) cancels the REQ. */
  function read$(card: PeekCard): Observable<ChannelPeek | undefined> {
    return defer(() => {
      const control = controlKeyFor(previewMaterial(card.bundle));
      return deps.pool.request(
        activityRelays(card.bundle.relays),
        [{ kinds: [GIFT_WRAP_KIND], authors: [control.pk] }],
        { timeout: requestTimeoutMs, eventStore: null },
      ).pipe(
        catchError(() => EMPTY),
        toArray(),
        map((wraps) => {
          // Nothing came back: say nothing rather than "0 channels".
          if (wraps.length === 0) return undefined;
          const peek = foldControlWraps(card.bundle, wraps, clock(), verify);
          return peek.count > 0 ? peek : undefined;
        }),
      );
    });
  }

  function settle(job: Job, value: ChannelPeek | undefined) {
    if (value) {
      cache.delete(job.key);
      cache.set(job.key, { value, at: clock() });
      while (cache.size > PEEK_CACHE_LIMIT) cache.delete(cache.keys().next().value!);
    }
    for (const subscriber of job.subscribers) {
      if (value) subscriber.next(value);
      subscriber.complete();
    }
  }

  function pump() {
    if (running) return;
    const next = queue.values().next().value;
    if (!next) return;
    queue.delete(next.key);
    running = next;
    read$(next.card).pipe(
      timeout({ first: timeoutMs }),
      catchError(() => of(undefined)),
      defaultIfEmpty(undefined),
    ).subscribe((value) => {
      running = undefined;
      settle(next, value);
      pump();
    });
  }

  /**
   * The channel count and public channel ids of `card`'s community. Emits once
   * and completes; completes without a value when the peek learned nothing.
   */
  function channelPeek$(card: PeekCard): Observable<ChannelPeek> {
    return new Observable<ChannelPeek>((subscriber) => {
      const views = deps.engineViews?.(card.cid);
      if (views) {
        // An engine already folds this community: wait for its first non-empty view.
        return views.pipe(
          filter((list) => list.length > 0),
          take(1),
          map((list) => summarizeChannels(list)),
          timeout({ first: timeoutMs }),
          catchError(() => EMPTY),
        ).subscribe(subscriber);
      }
      const key = `${card.cid}:${card.bundle.root_epoch}`;
      const cached = cache.get(key);
      if (cached && clock() - cached.at < ttlMs) {
        subscriber.next(cached.value);
        subscriber.complete();
        return;
      }
      let job = running?.key === key ? running : queue.get(key);
      if (!job) {
        job = { key, card, subscribers: new Set() };
        queue.set(key, job);
      }
      const entry = job;
      entry.subscribers.add(subscriber);
      pump();
      return () => {
        entry.subscribers.delete(subscriber);
        // Nobody is looking any more and it has not started: drop it.
        if (entry !== running && entry.subscribers.size === 0 && queue.get(key) === entry) queue.delete(key);
      };
    });
  }

  /** Test seam: drops cached results and waiting peeks (a running one still settles). */
  function reset() {
    queue.clear();
    cache.clear();
  }

  return { channelPeek$, reset };
}

/** A preview or joined engine of the active account already holding `cid`. */
function engineViews(cid: string): Observable<ChannelView[]> | undefined {
  let client: ConcordClient | null = null;
  concordClient$.pipe(take(1)).subscribe((value) => { client = value; });
  if (!client) return undefined;
  const active: ConcordClient = client;
  const preview = getPreview(cid);
  const community = (preview?.client === active ? preview.community : undefined) ?? active.getCommunity(cid);
  return community?.channelViews$;
}

const peek = createChannelPeek({ pool, engineViews });

/** The channel count and public channel ids of a Discover card's community; see {@link createChannelPeek}. */
export const channelPeek$ = peek.channelPeek$;
