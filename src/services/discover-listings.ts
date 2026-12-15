/**
 * Share to Discover: your own kind-3314 listings, and publishing or deleting
 * them. Listings are Armada-compatible (see `helpers/discover.ts`): a regular
 * event whose content is exactly a full invite link, un-listed with a
 * `k`-tagged NIP-09 deletion of every copy.
 *
 * `myListings$(pubkey)` reads your listings (and your deletions of them) per
 * subscription, and again when your relay list changes, from the relays
 * Discover reads (`helpers/discover-relays`). It adds them to the shared
 * EventStore, whose delete manager drops deleted ones, and folds the store's
 * copy. Publishing adds the signed event to the same store once a relay
 * accepts it, so the toggle and the Discover feed both see it at once.
 */
import type { ConcordInviteLink } from "@applesauce/concord";
import type { EventStore } from "applesauce-core";
import type { EventTemplate, Filter, NostrEvent } from "applesauce-core/helpers";
import type { PublishOptions } from "applesauce-relay";
import type { ISigner } from "applesauce-signers";
import {
  BehaviorSubject, catchError, combineLatest, debounceTime, defer, distinctUntilChanged, EMPTY, filter, firstValueFrom,
  ignoreElements, map, merge, Observable, ReplaySubject, share, switchMap, tap, timeout, toArray,
} from "rxjs";
import {
  buildListing, buildListingDeletion, chunk, DISCOVER_LISTING_KIND, foldListings, listingIds, type DiscoverListing,
} from "../helpers/discover";
import { discoverRelays$, discoverRelaysOnce } from "../helpers/discover-relays";
import { DISCOVER_LABEL } from "../helpers/discover-share";
import { accountPublishOptions, requireAccepted, type PublishVerdict } from "../helpers/publish";
import { eventStore, pool } from "../nostr";

const DELETION_KIND = 5;
const REQUEST_TIMEOUT_MS = 10_000;
const IDS_PER_FILTER = 100;

export interface MyListingsState {
  /** Your standing listings, newest first, each with its older copies. */
  listings: DiscoverListing[];
  /** The relay read is still running. */
  loading: boolean;
}

/** A deletion that at least one relay accepted, and the relays that refused it. */
export interface UnlistResult {
  event: NostrEvent;
  /** Relays that did not accept the deletion; they may still serve the listing. */
  rejected: string[];
}

export interface DiscoverListingsDeps {
  pool: {
    request: (relays: string[], filters: Filter[]) => Observable<NostrEvent>;
    publish: (relays: string[], event: NostrEvent, options?: PublishOptions) => Promise<readonly PublishVerdict[]>;
  };
  eventStore: EventStore;
  requestTimeoutMs?: number;
  /** How long a publish waits for your relay list before using the stock relays (ms). */
  relayListTimeoutMs?: number;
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

const sameList = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((v, i) => v === b[i]);
const rejectedRelays = (verdicts: readonly PublishVerdict[]) => verdicts.filter((v) => !v.ok).map((v) => v.from);

export function createDiscoverListingsService(deps: DiscoverListingsDeps) {
  const requestTimeoutMs = deps.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
  const shared = new Map<string, Observable<MyListingsState>>();

  /** Where Discover reads and listings publish (see `helpers/discover-relays`), for one publish. */
  const relaysFor = (pubkey: string) => discoverRelaysOnce(pubkey, deps.eventStore, deps.relayListTimeoutMs);

  const request = (relays: string[], filters: Filter[]) =>
    defer(() => deps.pool.request(relays, filters)).pipe(
      timeout({ each: requestTimeoutMs }),
      // A silent or failing relay set leaves whatever the store already holds.
      catchError(() => EMPTY),
    );

  /** One read of your listings, then of `k`-less deletions of them, into the store. */
  function load(pubkey: string, relays: string[]): Observable<never> {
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

  /** Your standing kind-3314 listings, read per subscription and again when your relay list changes; shared per pubkey. */
  function myListings$(pubkey: string): Observable<MyListingsState> {
    const existing = shared.get(pubkey);
    if (existing) return existing;
    const loading$ = new BehaviorSubject(true);
    const read$ = discoverRelays$(pubkey, deps.eventStore).pipe(
      // Collapse the synchronous stock-then-own emissions into one read.
      debounceTime(0),
      distinctUntilChanged<string[]>(sameList),
      switchMap((relays) => defer(() => {
        loading$.next(true);
        return load(pubkey, relays).pipe(tap({ finalize: () => loading$.next(false) }));
      })),
    );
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

  async function signAndPublish(signer: ISigner, pubkey: string, template: EventTemplate): Promise<UnlistResult> {
    const signed = await signer.signEvent(template);
    if (signed.pubkey !== pubkey) throw new Error("Signed by a different account");
    const verdicts = requireAccepted(await deps.pool.publish(await relaysFor(pubkey), signed, accountPublishOptions(signer, pubkey)));
    deps.eventStore.add(signed);
    return { event: signed, rejected: rejectedRelays(verdicts) };
  }

  /** Sign and publish a listing of `link`, the full invite URL. */
  async function publishListing(signer: ISigner, pubkey: string, link: string): Promise<NostrEvent> {
    const template = buildListing(link);
    if (!template) throw new Error("Not an invite link");
    return (await signAndPublish(signer, pubkey, template)).event;
  }

  /** Sign and publish a NIP-09 deletion of every listing copy in `ids`, reporting the relays that refused it. */
  async function unlist(signer: ISigner, pubkey: string, ids: readonly string[]): Promise<UnlistResult> {
    const template = buildListingDeletion(ids);
    if (!template) throw new Error("Nothing to unlist");
    return signAndPublish(signer, pubkey, template);
  }

  /** Send an already signed deletion again to the relays that refused it; returns those that still refuse. */
  async function retryUnlist(signer: ISigner, pubkey: string, result: UnlistResult): Promise<UnlistResult> {
    const verdicts = await deps.pool.publish(result.rejected, result.event, accountPublishOptions(signer, pubkey));
    return { event: result.event, rejected: rejectedRelays(verdicts) };
  }

  /**
   * Unlist every listing of these just-revoked links that were minted for
   * Discover. Waits for your listings to finish loading; undefined when none.
   */
  async function unlistLinks(
    signer: ISigner,
    pubkey: string,
    invites: readonly Pick<ConcordInviteLink, "label" | "signerPubkey">[],
  ): Promise<UnlistResult | undefined> {
    const signers = new Set(invites.filter((i) => i.label === DISCOVER_LABEL).map((i) => i.signerPubkey));
    if (!signers.size) return undefined;
    const { listings } = await firstValueFrom(myListings$(pubkey).pipe(filter((state) => !state.loading)));
    const ids = listings.filter((l) => signers.has(l.linkSigner)).flatMap(listingIds);
    return ids.length ? unlist(signer, pubkey, ids) : undefined;
  }

  return { myListings$, publishListing, unlist, retryUnlist, unlistLinks, relaysFor };
}

let service: ReturnType<typeof createDiscoverListingsService> | undefined;
/** Built on first use, so importing this module (e.g. via the Invites page) touches nothing. */
const app = () => (service ??= createDiscoverListingsService({ pool, eventStore }));

/** Your standing Discover listings; shared per pubkey, read from relays per subscription. */
export const myListings$ = (pubkey: string) => app().myListings$(pubkey);
/** Sign and publish a Discover listing of a full invite link. */
export const publishListing = (signer: ISigner, pubkey: string, link: string) => app().publishListing(signer, pubkey, link);
/** Sign and publish the NIP-09 deletion of these listing ids. */
export const unlistListings = (signer: ISigner, pubkey: string, ids: readonly string[]) => app().unlist(signer, pubkey, ids);
/** Send a partly refused deletion again to the relays that refused it. */
export const retryUnlist = (signer: ISigner, pubkey: string, result: UnlistResult) => app().retryUnlist(signer, pubkey, result);
/** Unlist the listings of just-revoked Discover links. */
export const unlistRevokedLinks = (
  signer: ISigner,
  pubkey: string,
  invites: readonly Pick<ConcordInviteLink, "label" | "signerPubkey">[],
) => app().unlistLinks(signer, pubkey, invites);
