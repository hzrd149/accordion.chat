/**
 * Share to Discover: your own kind-3314 listings, and publishing or deleting
 * them. Listings are Armada-compatible (see `helpers/discover.ts`): a regular
 * event whose content is exactly a full invite link, un-listed with a
 * `k`-tagged NIP-09 deletion of every copy.
 *
 * `myListings$(pubkey)` reads your listings (and your deletions of them) once
 * per subscription from the relays Discover reads, adds them to the shared
 * EventStore, whose delete manager drops deleted ones, and folds the store's
 * copy. Publishing adds the signed event to the same store once a relay
 * accepts it, so the toggle and the Discover feed both see it at once.
 */
import { STOCK_RELAYS } from "@applesauce/concord/helpers";
import type { EventStore } from "applesauce-core";
import { getInboxes, getOutboxes, type EventTemplate, type Filter, type NostrEvent } from "applesauce-core/helpers";
import { normalizeRelayUrl } from "applesauce-core/helpers/relays";
import type { PublishOptions } from "applesauce-relay";
import type { ISigner } from "applesauce-signers";
import {
  BehaviorSubject, catchError, combineLatest, defer, EMPTY, ignoreElements, map, merge, Observable,
  ReplaySubject, share, switchMap, tap, timeout, toArray,
} from "rxjs";
import {
  buildListing, buildListingDeletion, chunk, DISCOVER_LISTING_KIND, foldListings, type DiscoverListing,
} from "../helpers/discover";
import { accountPublishOptions, requireAccepted, type PublishVerdict } from "../helpers/publish";
import { eventStore, pool } from "../nostr";

const DELETION_KIND = 5;
const RELAY_LIST_KIND = 10002;
const REQUEST_TIMEOUT_MS = 10_000;
const IDS_PER_FILTER = 100;

export interface MyListingsState {
  /** Your standing listings, newest first, each with its older copies. */
  listings: DiscoverListing[];
  /** The relay read is still running. */
  loading: boolean;
}

export interface DiscoverListingsDeps {
  pool: {
    request: (relays: string[], filters: Filter[]) => Observable<NostrEvent>;
    publish: (relays: string[], event: NostrEvent, options?: PublishOptions) => Promise<readonly PublishVerdict[]>;
  };
  eventStore: Pick<EventStore, "add" | "timeline" | "getReplaceable">;
  requestTimeoutMs?: number;
}

/** The filters for `pubkey`'s listings and their `k`-tagged deletions. */
export function myListingFilters(pubkey: string): Filter[] {
  return [
    { kinds: [DISCOVER_LISTING_KIND], authors: [pubkey] },
    { kinds: [DELETION_KIND], authors: [pubkey], "#k": [String(DISCOVER_LISTING_KIND)] },
  ];
}

/** Deletions of these listings that lack a `k` tag (other clients). */
export function myDeletionFilters(pubkey: string, ids: readonly string[]): Filter[] {
  return chunk(ids, IDS_PER_FILTER).map((part) => ({ kinds: [DELETION_KIND], authors: [pubkey], "#e": [...part] }));
}

/**
 * A relay list normalised, deduplicated and sorted, as Discover's `relaySet`
 * builds it; kept here so the Invites page does not load the Discover feed.
 */
function relaySet(...lists: readonly (readonly string[])[]): string[] {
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

export function createDiscoverListingsService(deps: DiscoverListingsDeps) {
  const requestTimeoutMs = deps.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
  const shared = new Map<string, Observable<MyListingsState>>();

  /** Stock relays plus your own NIP-65 relays (any marker): where Discover reads and listings publish. */
  function relaysFor(pubkey: string): string[] {
    const list = deps.eventStore.getReplaceable(RELAY_LIST_KIND, pubkey);
    return relaySet(STOCK_RELAYS, list ? getOutboxes(list) : [], list ? getInboxes(list) : []);
  }

  const request = (relays: string[], filters: Filter[]) =>
    defer(() => deps.pool.request(relays, filters)).pipe(
      timeout({ each: requestTimeoutMs }),
      // A silent or failing relay set leaves whatever the store already holds.
      catchError(() => EMPTY),
    );

  /** One read of your listings, then of `k`-less deletions of them, into the store. */
  function load(pubkey: string): Observable<never> {
    const relays = relaysFor(pubkey);
    return request(relays, myListingFilters(pubkey)).pipe(
      tap((event) => deps.eventStore.add(event)),
      toArray(),
      switchMap((events) => {
        const ids = events.filter((e) => e.kind === DISCOVER_LISTING_KIND).map((e) => e.id);
        const filters = myDeletionFilters(pubkey, ids);
        return filters.length ? request(relays, filters).pipe(tap((event) => deps.eventStore.add(event))) : EMPTY;
      }),
      ignoreElements(),
    );
  }

  /** Your standing kind-3314 listings, read once per subscription; shared per pubkey. */
  function myListings$(pubkey: string): Observable<MyListingsState> {
    const existing = shared.get(pubkey);
    if (existing) return existing;
    const loading$ = new BehaviorSubject(true);
    const read$ = defer(() => {
      loading$.next(true);
      return load(pubkey).pipe(tap({ finalize: () => loading$.next(false) }));
    });
    const listings$ = (deps.eventStore.timeline({ kinds: [DISCOVER_LISTING_KIND], authors: [pubkey] }, { batchWindow: false }) as Observable<NostrEvent[]>).pipe(
      // Unbatched: your own listings are few, and the toggle must not flash "unlisted" after the read.
      map((events) => foldListings(events)),
    );
    const state$ = merge(
      combineLatest([listings$, loading$]).pipe(map(([listings, loading]) => ({ listings, loading }))),
      read$,
    ).pipe(share({ connector: () => new ReplaySubject<MyListingsState>(1), resetOnRefCountZero: true }));
    shared.set(pubkey, state$);
    return state$;
  }

  async function signAndPublish(signer: ISigner, pubkey: string, template: EventTemplate): Promise<NostrEvent> {
    const signed = await signer.signEvent(template);
    if (signed.pubkey !== pubkey) throw new Error("Signed by a different account");
    requireAccepted(await deps.pool.publish(relaysFor(pubkey), signed, accountPublishOptions(signer, pubkey)));
    deps.eventStore.add(signed);
    return signed;
  }

  /** Sign and publish a listing of `link`, the full invite URL. */
  function publishListing(signer: ISigner, pubkey: string, link: string): Promise<NostrEvent> {
    const template = buildListing(link);
    if (!template) return Promise.reject(new Error("Not an invite link"));
    return signAndPublish(signer, pubkey, template);
  }

  /** Sign and publish a NIP-09 deletion of every listing copy in `ids`. */
  function unlist(signer: ISigner, pubkey: string, ids: readonly string[]): Promise<NostrEvent> {
    const template = buildListingDeletion(ids);
    if (!template) return Promise.reject(new Error("Nothing to unlist"));
    return signAndPublish(signer, pubkey, template);
  }

  return { myListings$, publishListing, unlist, relaysFor };
}

let service: ReturnType<typeof createDiscoverListingsService> | undefined;
/** Built on first use, so importing this module (e.g. via the Invites page) touches nothing. */
const app = () => (service ??= createDiscoverListingsService({ pool, eventStore }));

/** Your standing Discover listings; shared per pubkey, read from relays once per subscription. */
export const myListings$ = (pubkey: string) => app().myListings$(pubkey);
/** Sign and publish a Discover listing of a full invite link. */
export const publishListing = (signer: ISigner, pubkey: string, link: string) => app().publishListing(signer, pubkey, link);
/** Sign and publish the NIP-09 deletion of these listing ids. */
export const unlistListings = (signer: ISigner, pubkey: string, ids: readonly string[]) => app().unlist(signer, pubkey, ids);
