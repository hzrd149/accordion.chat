/**
 * The relays Discover reads listings from and Share to Discover publishes them
 * to: the stock relays plus the viewer's own NIP-65 relays (any marker). One
 * source for both, so the read and publish sets cannot drift apart. Own relays
 * are trusted: no `filterRelays`.
 */
import { STOCK_RELAYS } from "@applesauce/concord/helpers";
import { castUser } from "applesauce-common/casts";
import type { CastRefEventStore } from "applesauce-core/casts";
import { normalizeRelayUrl } from "applesauce-core/helpers/relays";
import { combineLatest, map, of, startWith, type Observable } from "rxjs";

/** How long a one-off publish waits for the viewer's relay list before using what it has (ms). */
export const RELAY_LIST_TIMEOUT_MS = 2000;

/** A relay list normalised, deduplicated and sorted; unparseable URLs are dropped. */
export function relaySet(...lists: readonly (readonly string[])[]): string[] {
  const out = new Set<string>();
  for (const list of lists) {
    for (const relay of list) {
      try {
        out.add(normalizeRelayUrl(relay));
      } catch {
        // Not a relay URL.
      }
    }
  }
  return [...out].sort();
}

/** The Discover relay set for `pubkey`, re-emitted as their NIP-65 list arrives or changes. */
export function discoverRelays$(pubkey: string | undefined, store: CastRefEventStore): Observable<string[]> {
  if (!pubkey) return of(relaySet(STOCK_RELAYS));
  const user = castUser(pubkey, store);
  return combineLatest([
    user.outboxes$.pipe(startWith(undefined)),
    user.inboxes$.pipe(startWith(undefined)),
  ]).pipe(map(([outboxes, inboxes]) => relaySet(STOCK_RELAYS, outboxes ?? [], inboxes ?? [])));
}

/** The Discover relay set for one publish: waits briefly for the viewer's relay list, then settles for stock relays. */
export async function discoverRelaysOnce(
  pubkey: string,
  store: CastRefEventStore,
  timeoutMs = RELAY_LIST_TIMEOUT_MS,
): Promise<string[]> {
  const user = castUser(pubkey, store);
  const [outboxes, inboxes] = await Promise.all([
    user.outboxes$.$first(timeoutMs, []),
    user.inboxes$.$first(timeoutMs, []),
  ]);
  return relaySet(STOCK_RELAYS, outboxes ?? [], inboxes ?? []);
}
