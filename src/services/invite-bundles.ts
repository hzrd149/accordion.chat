// Batched, read-only resolution of invite links to their CORD-05 §1 bundles.
//
// The Join modal's preview and Discover cards share this one validation path:
// parse the link, fetch the link signer's newest kind-33301 bundle from the
// link's (filtered) bootstrap relays, reject tombstones, decrypt with the
// link's token and self-certify the result. Expired bundles still resolve
// (only joining refuses), flagged `expired`.
//
// Requests are queued for a short window, grouped by relay set and sent as one
// REQ per group. Found bundle events are cached in memory for `CACHE_TTL_MS`,
// so a revocation published mid-session is noticed on a later resolve; callers
// that must see the current state (the Join modal) pass `fresh`. Nothing is
// ever persisted. Misses are not cached, so re-entering a link retries.
import { Observable, defer, from, map, startWith, timeout, catchError, EMPTY, toArray, lastValueFrom } from "rxjs";
import type { NostrEvent } from "applesauce-core/helpers/event";
import { unixNow } from "applesauce-core/helpers";
import {
  INVITE_BUNDLE_KIND,
  STOCK_RELAYS,
  filterRelays,
  getInviteBundle,
  isInviteBundleExpired,
  isInviteBundleRevoked,
  isValidInviteBundle,
  parseInviteLink,
  validateInviteBundle,
} from "@applesauce/concord/helpers";
import type { InviteBundle } from "@applesauce/concord";
import { pool } from "../nostr";

export type BundleState =
  | { status: "loading" }
  | { status: "ready"; bundle: InviteBundle; expired: boolean }
  /** The newest bundle is a revocation tombstone. */
  | { status: "revoked" }
  /** The link does not parse, or its bundle fails decryption or verification. */
  | { status: "invalid"; error?: string }
  /** No bundle was found on the link's relays. */
  | { status: "missing" };

/** How long requests are collected before one batch is sent. */
export const BATCH_MS = 150;
/** Inactivity timeout per batch request, as the Join modal always used. */
export const FETCH_TIMEOUT_MS = 10000;

/** How long a found bundle event is reused before it is fetched again. */
export const CACHE_TTL_MS = 3 * 60 * 1000;
/** Entries kept per cache; the oldest are evicted first. */
export const CACHE_LIMIT = 500;

type Outcome = Exclude<BundleState, { status: "loading" | "ready" }> | { status: "ready"; bundle: InviteBundle };
type Pending = { signer: string; relays: string[]; resolve: (event: NostrEvent | undefined) => void };
type Fetch = { promise: Promise<NostrEvent | undefined>; foundAt?: number };

/** Newest valid bundle event per link signer and relay set: in flight or found. */
const fetches = new Map<string, Fetch>();
/** Verified outcome per full link (signer + token) and the bundle event it was derived from, excluding expiry. */
const outcomes = new Map<string, { eventId: string; outcome: Outcome }>();
/** Requests waiting for the next batch, keyed like `fetches`. */
let queue = new Map<string, Pending>();
let timer: ReturnType<typeof setTimeout> | undefined;

/** Inserts `key` as the newest entry, evicting the oldest past `CACHE_LIMIT`. */
function remember<V>(cache: Map<string, V>, key: string, value: V) {
  cache.delete(key);
  cache.set(key, value);
  while (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value!);
}

/** Relay hints a card resolved automatically for every reader of a message may dial. */
export const CARD_HINT_LIMIT = 3;

/**
 * The relays a link's bundle is fetched from: its untrusted hints, filtered, else stock relays.
 * With `hintLimit`, at most that many hints are kept, always alongside the stock relays, so a
 * crafted link cannot make a reader dial many relays of its choosing.
 */
export function bundleRelays(bootstrapRelays: string[], hintLimit?: number): string[] {
  const bootstrap = filterRelays(bootstrapRelays);
  if (hintLimit !== undefined) return [...new Set([...bootstrap.slice(0, Math.max(0, hintLimit)), ...STOCK_RELAYS])];
  return bootstrap.length ? bootstrap : STOCK_RELAYS;
}

/** The newest structurally valid bundle event among `events`, if any. */
export function newestBundle(events: NostrEvent[]): NostrEvent | undefined {
  return events.filter((e) => isValidInviteBundle(e)).sort((a, b) => b.created_at - a.created_at)[0];
}

async function flush() {
  timer = undefined;
  const batch = queue;
  queue = new Map();
  const groups = new Map<string, { relays: string[]; pending: Pending[] }>();
  for (const pending of batch.values()) {
    const key = relaysKey(pending.relays);
    let group = groups.get(key);
    if (!group) groups.set(key, (group = { relays: pending.relays, pending: [] }));
    group.pending.push(pending);
  }
  await Promise.all([...groups.values()].map(async ({ relays, pending }) => {
    let events: NostrEvent[] = [];
    try {
      // Keep what arrived before a stalled relay times out; `defer` turns a
      // synchronous throw from the pool into an error caught here.
      events = await lastValueFrom(
        defer(() => pool.request(relays, [{ kinds: [INVITE_BUNDLE_KIND], authors: pending.map((p) => p.signer) }]))
          .pipe(timeout(FETCH_TIMEOUT_MS), catchError(() => EMPTY), toArray()),
      );
    } catch {
      // Every pending signer settles as missing.
    }
    for (const { signer, resolve } of pending) {
      let newest: NostrEvent | undefined;
      try {
        newest = newestBundle(events.filter((e) => e.pubkey === signer));
      } catch {
        // A malformed event settles this signer as missing.
      }
      resolve(newest);
    }
  }));
}

const relaysKey = (relays: string[]) => [...relays].sort().join(" ");

function fetchNewest(signer: string, relays: string[], fresh: boolean): Promise<NostrEvent | undefined> {
  const key = `${signer} ${relaysKey(relays)}`;
  const cached = fetches.get(key);
  // An unsettled fetch is still current; a found one is reused within its TTL unless `fresh`.
  if (cached && (cached.foundAt === undefined || (!fresh && Date.now() - cached.foundAt < CACHE_TTL_MS)))
    return cached.promise;
  const entry: Fetch = {
    promise: new Promise<NostrEvent | undefined>((resolve) => {
      queue.set(key, { signer, relays, resolve });
      timer ??= setTimeout(flush, BATCH_MS);
    }),
  };
  remember(fetches, key, entry);
  void entry.promise.then((event) => {
    if (fetches.get(key) !== entry) return;
    if (event) entry.foundAt = Date.now();
    else fetches.delete(key);
  });
  return entry.promise;
}

/** A bare copy, so the decryption cached on one event object never serves another link's token. */
function copyEvent({ id, pubkey, created_at, kind, tags, content, sig }: NostrEvent): NostrEvent {
  return { id, pubkey, created_at, kind, tags, content, sig };
}

async function resolveOutcome(link: string, fresh: boolean, hintLimit: number | undefined): Promise<Outcome> {
  let parsed: ReturnType<typeof parseInviteLink>;
  try {
    parsed = parseInviteLink(link);
  } catch {
    return { status: "invalid" };
  }
  const event = await fetchNewest(parsed.linkSigner, bundleRelays(parsed.bootstrapRelays, hintLimit), fresh);
  if (!event) return { status: "missing" };
  if (isInviteBundleRevoked(event)) return { status: "revoked" };
  const known = outcomes.get(link);
  if (known?.eventId === event.id) return known.outcome;
  let outcome: Outcome;
  try {
    const bundle = validateInviteBundle(getInviteBundle(copyEvent(event), parsed.token));
    outcome = bundle ? { status: "ready", bundle } : { status: "invalid" };
  } catch (e) {
    outcome = { status: "invalid", error: (e as Error).message };
  }
  remember(outcomes, link, { eventId: event.id, outcome });
  return outcome;
}

export type ResolveBundleOptions = {
  /** Fetch the newest bundle event even if a found one is cached (requests already queued or in flight are shared). */
  fresh?: boolean;
  /** Dial at most this many of the link's relay hints, plus the stock relays (see `bundleRelays`). */
  hintLimit?: number;
};

/** Resolves an invite link to its bundle, starting with `loading`. Expiry is judged on emission. */
export function resolveBundle(link: string, { fresh = false, hintLimit }: ResolveBundleOptions = {}): Observable<BundleState> {
  const trimmed = link.trim();
  return defer(() => from(resolveOutcome(trimmed, fresh, hintLimit))).pipe(
    map((outcome): BundleState => outcome.status === "ready"
      ? { status: "ready", bundle: outcome.bundle, expired: isInviteBundleExpired(outcome.bundle, unixNow()) }
      : outcome),
    startWith({ status: "loading" } as BundleState),
  );
}

/** Test seam: drops the session cache and any queued requests. */
export function resetInviteBundles() {
  if (timer) clearTimeout(timer);
  timer = undefined;
  queue = new Map();
  fetches.clear();
  outcomes.clear();
}
