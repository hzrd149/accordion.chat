// Batched, read-only resolution of invite links to their CORD-05 §1 bundles.
//
// The Join modal's preview and Discover cards share this one validation path:
// parse the link, fetch the link signer's newest kind-33301 bundle from the
// link's (filtered) bootstrap relays, reject tombstones, decrypt with the
// link's token and self-certify the result. Expired bundles still resolve
// (only joining refuses), flagged `expired`.
//
// Requests are queued for a short window, grouped by relay set and sent as one
// REQ per group. Found bundles are cached in memory for the session; nothing is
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

type Pending = { relays: string[]; resolve: (event: NostrEvent | undefined) => void };

/** Newest valid bundle event per link signer: in flight or found. */
const fetches = new Map<string, Promise<NostrEvent | undefined>>();
/** Verified outcome per full link (signer + token), excluding expiry. */
const outcomes = new Map<string, Exclude<BundleState, { status: "loading" | "ready" }> | { status: "ready"; bundle: InviteBundle }>();
let queue = new Map<string, Pending>();
let timer: ReturnType<typeof setTimeout> | undefined;

/** The relays a link's bundle is fetched from: its untrusted hints, filtered, else stock relays. */
export function bundleRelays(bootstrapRelays: string[]): string[] {
  const bootstrap = filterRelays(bootstrapRelays);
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
  const groups = new Map<string, { relays: string[]; signers: Map<string, Pending> }>();
  for (const [signer, pending] of batch) {
    const key = [...pending.relays].sort().join(" ");
    let group = groups.get(key);
    if (!group) groups.set(key, (group = { relays: pending.relays, signers: new Map() }));
    group.signers.set(signer, pending);
  }
  await Promise.all([...groups.values()].map(async ({ relays, signers }) => {
    // Keep what arrived before a stalled relay times out.
    const events = await lastValueFrom(
      pool.request(relays, [{ kinds: [INVITE_BUNDLE_KIND], authors: [...signers.keys()] }])
        .pipe(timeout(FETCH_TIMEOUT_MS), catchError(() => EMPTY), toArray()),
    ).catch(() => [] as NostrEvent[]);
    for (const [signer, { resolve }] of signers)
      resolve(newestBundle(events.filter((e) => e.pubkey === signer)));
  }));
}

function fetchNewest(signer: string, relays: string[]): Promise<NostrEvent | undefined> {
  const cached = fetches.get(signer);
  if (cached) return cached;
  const promise = new Promise<NostrEvent | undefined>((resolve) => {
    queue.set(signer, { relays, resolve });
    timer ??= setTimeout(flush, BATCH_MS);
  });
  fetches.set(signer, promise);
  void promise.then((event) => {
    if (!event) fetches.delete(signer);
  });
  return promise;
}

/** A bare copy, so the decryption cached on one event object never serves another link's token. */
function copyEvent({ id, pubkey, created_at, kind, tags, content, sig }: NostrEvent): NostrEvent {
  return { id, pubkey, created_at, kind, tags, content, sig };
}

async function resolveOutcome(link: string) {
  let parsed: ReturnType<typeof parseInviteLink>;
  try {
    parsed = parseInviteLink(link);
  } catch {
    return { status: "invalid" } as const;
  }
  const event = await fetchNewest(parsed.linkSigner, bundleRelays(parsed.bootstrapRelays));
  const known = outcomes.get(link);
  if (known) return known;
  if (!event) return { status: "missing" } as const;
  if (isInviteBundleRevoked(event)) return { status: "revoked" } as const;
  let outcome: Exclude<BundleState, { status: "loading" | "ready" }> | { status: "ready"; bundle: InviteBundle };
  try {
    const bundle = validateInviteBundle(getInviteBundle(copyEvent(event), parsed.token));
    outcome = bundle ? { status: "ready", bundle } : { status: "invalid" };
  } catch (e) {
    outcome = { status: "invalid", error: (e as Error).message };
  }
  outcomes.set(link, outcome);
  return outcome;
}

/** Resolves an invite link to its bundle, starting with `loading`. Expiry is judged on emission. */
export function resolveBundle(link: string): Observable<BundleState> {
  const trimmed = link.trim();
  return defer(() => from(resolveOutcome(trimmed))).pipe(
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
