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
// channels give the count. The REQ goes to the bundle's own relays, filtered
// and capped like card hints, else the stock relays.
//
// Anyone can publish at the control address, so the work is capped: at most
// `PEEK_WRAP_LIMIT` distinct wraps are opened, a peek that receives more gives
// up unread, and opening yields to the main thread every `PEEK_CHUNK` wraps.
//
// It never signs, publishes or subscribes, and nothing reaches the shared
// EventStore (`eventStore: null`). Results live in memory only, by
// `cid:epoch:control address`; decrypted control content is dropped as soon as
// it is folded. Peeks run one at a time, first come first served, each bounded
// by `timeoutMs`; a peek whose subscribers all leave is dropped, and a running
// one is cancelled. When a preview or joined engine already holds the
// community, its `channelViews$` answers.
//
// Like the bundle itself, a peek is not root-authenticated (see the preview
// handoff): it is a card hint, not an authority.
import { EMPTY, Observable, catchError, defaultIfEmpty, defer, distinct, filter, map, of, switchMap, take, timeout, toArray, type Subscription } from "rxjs";
import type { Filter, NostrEvent } from "applesauce-core/helpers";
import { verifyEvent } from "applesauce-core/helpers";
import type { ChannelView, ConcordClient, InviteBundle, JoinMaterial } from "@applesauce/concord";
import { GIFT_WRAP_KIND, STOCK_RELAYS, controlKeyFor, decodeWrap, filterRelays, foldControl } from "@applesauce/concord/helpers";
import type { DecodedEvent } from "@applesauce/concord";
import { previewMaterial } from "../helpers/preview-material";
import { CARD_HINT_LIMIT } from "./invite-bundles";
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
/** The most distinct wraps a peek opens; one that receives more gives up. */
export const PEEK_WRAP_LIMIT = 500;
/** Wraps opened between yields to the main thread. */
export const PEEK_CHUNK = 50;

/** What a peek learns: how many live channels. */
export interface ChannelPeek {
  count: number;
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

/** The relays a community is peeked on: its own, filtered and capped like card hints, else stock relays. */
export function peekRelays(relays: readonly string[] | undefined): string[] {
  const own = filterRelays(Array.isArray(relays) ? [...relays] : []).slice(0, CARD_HINT_LIMIT);
  return own.length ? own : STOCK_RELAYS;
}

/** Count live channels. */
export function summarizeChannels(channels: readonly { deleted?: boolean }[]): ChannelPeek {
  return { count: channels.filter((channel) => !channel.deleted).length };
}

/**
 * Opens Control Plane wraps one at a time, then folds them. Wraps not at the
 * control address, badly signed or undecodable are skipped. A wrap id counts
 * once, but only after its signature passes, so a badly signed copy cannot
 * mask the real wrap.
 */
function controlOpener(material: JoinMaterial, verify: (event: NostrEvent) => boolean) {
  const control = controlKeyFor(material);
  const seen = new Set<string>();
  const decoded: DecodedEvent[] = [];
  return {
    open(wrap: NostrEvent) {
      if (wrap.kind !== GIFT_WRAP_KIND || wrap.pubkey !== control.pk || seen.has(wrap.id)) return;
      if (!verify(wrap)) return;
      seen.add(wrap.id);
      const event = decodeWrap(wrap, control.convKey);
      if (event) decoded.push(event);
    },
    fold(nowMs: number): ChannelPeek {
      return summarizeChannels(foldControl(decoded, material, undefined, { nowMs }).channels);
    },
  };
}

/** Open and fold a community's Control Plane wraps at once; see {@link controlOpener}. */
export function foldControlWraps(
  bundle: InviteBundle,
  wraps: readonly NostrEvent[],
  nowMs: number,
  verify: (event: NostrEvent) => boolean = verifyEvent,
): ChannelPeek {
  const opener = controlOpener(previewMaterial(bundle), verify);
  for (const wrap of wraps) opener.open(wrap);
  return opener.fold(nowMs);
}

/**
 * {@link foldControlWraps}, yielding to the main thread after every `chunk`
 * wraps. The first chunk is opened at once; unsubscribing stops the rest.
 */
export function foldControlWraps$(
  bundle: InviteBundle,
  wraps: readonly NostrEvent[],
  clock: () => number,
  verify: (event: NostrEvent) => boolean = verifyEvent,
  chunk = PEEK_CHUNK,
): Observable<ChannelPeek> {
  return new Observable<ChannelPeek>((subscriber) => {
    let opener: ReturnType<typeof controlOpener>;
    try {
      opener = controlOpener(previewMaterial(bundle), verify);
    } catch (error) {
      subscriber.error(error);
      return;
    }
    let index = 0;
    let handle: ReturnType<typeof setTimeout> | undefined;
    const step = () => {
      try {
        for (const end = Math.min(index + chunk, wraps.length); index < end; index++) opener.open(wraps[index]);
        if (index < wraps.length) {
          handle = setTimeout(step, 0);
          return;
        }
        subscriber.next(opener.fold(clock()));
        subscriber.complete();
      } catch (error) {
        subscriber.error(error);
      }
    };
    step();
    return () => clearTimeout(handle);
  });
}

/** The control address a peek of `bundle` reads, or `undefined` for unreadable material. */
function controlAddress(bundle: InviteBundle): string | undefined {
  try {
    return controlKeyFor(previewMaterial(bundle)).pk;
  } catch {
    return undefined;
  }
}

/**
 * A peek's cache key: `cid:epoch:control address`. The address is part of it,
 * so a crafted bundle with a real cid but another root or `control_pk` cannot
 * answer for the real one.
 */
export function peekKey(card: PeekCard, control: string): string {
  return `${card.cid}:${card.bundle.root_epoch}:${control}`;
}

type Job = {
  key: string;
  card: PeekCard;
  control: string;
  subscribers: Set<{ next: (value: ChannelPeek) => void; complete: () => void }>;
  /** The running read, once started. */
  subscription?: Subscription;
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

  /** One peek: the REQ and the fold. Unsubscribing (the timeout) cancels both. */
  function read$(card: PeekCard, control: string): Observable<ChannelPeek | undefined> {
    return defer(() =>
      deps.pool.request(
        peekRelays(card.bundle.relays),
        [{ kinds: [GIFT_WRAP_KIND], authors: [control], limit: PEEK_WRAP_LIMIT }],
        { timeout: requestTimeoutMs, eventStore: null },
      ),
    ).pipe(
      catchError(() => EMPTY),
      // Relays repeat each other's wraps; count each once. One past the cap is enough to give up.
      distinct((wrap) => wrap.id),
      take(PEEK_WRAP_LIMIT + 1),
      toArray(),
      switchMap((wraps) => {
        // Nothing came back, or a flood: say nothing rather than a guess, and open nothing.
        if (wraps.length === 0 || wraps.length > PEEK_WRAP_LIMIT) return of(undefined);
        return foldControlWraps$(card.bundle, wraps, clock, verify).pipe(map((peek) => (peek.count > 0 ? peek : undefined)));
      }),
    );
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
    const subscription = read$(next.card, next.control).pipe(
      timeout({ first: timeoutMs }),
      catchError(() => of(undefined)),
      defaultIfEmpty(undefined),
    ).subscribe((value) => {
      running = undefined;
      settle(next, value);
      pump();
    });
    // Still running (it did not settle synchronously): keep it, so it can be cancelled.
    if (running === next) next.subscription = subscription;
  }

  /**
   * The channel count of `card`'s community. Emits once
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
      const control = controlAddress(card.bundle);
      if (!control) {
        subscriber.complete();
        return;
      }
      const key = peekKey(card, control);
      const cached = cache.get(key);
      if (cached && clock() - cached.at < ttlMs) {
        subscriber.next(cached.value);
        subscriber.complete();
        return;
      }
      let job = running?.key === key ? running : queue.get(key);
      if (!job) {
        job = { key, card, control, subscribers: new Set() };
        queue.set(key, job);
      }
      const entry = job;
      entry.subscribers.add(subscriber);
      pump();
      return () => {
        entry.subscribers.delete(subscriber);
        if (entry.subscribers.size > 0) return;
        // Nobody is looking any more: drop it if waiting, cancel it and move on if running.
        if (queue.get(key) === entry) queue.delete(key);
        else if (entry === running) {
          running = undefined;
          entry.subscription?.unsubscribe();
          pump();
        }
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

/** The channel count of a Discover card's community; see {@link createChannelPeek}. */
export const channelPeek$ = peek.channelPeek$;
