import type { ConcordClient, ConcordCommunity } from "@applesauce/concord";
import { auditTime, BehaviorSubject, catchError, concatMap, distinctUntilChanged, EMPTY as EMPTY_STREAM, filter, from, map, merge, Subject, switchMap, takeUntil } from "rxjs";
import { communityEnvelopeDatabase$ } from "./concord-envelopes";

const HISTORY = 20;

interface SyncEvent {
  id: string;
  kind: number;
  source: string;
  observedAt: number;
}

interface SyncActivity {
  events: readonly SyncEvent[];
}

const EMPTY: SyncActivity = { events: [] };
const journals = new WeakMap<ConcordClient, BehaviorSubject<ReadonlyMap<string, SyncActivity>>>();
function journalFor(client: ConcordClient) {
  let journal = journals.get(client);
  if (!journal) {
    journal = new BehaviorSubject<ReadonlyMap<string, SyncActivity>>(new Map());
    journals.set(client, journal);
  }
  return journal;
}
const sameItems = <T>(a: readonly T[], b: readonly T[]) =>
  a.length === b.length && a.every((item, index) => item === b[index]);

function communityEvents(community: ConcordCommunity) {
  return communityEnvelopeDatabase$(community).pipe(
    switchMap((database) => database ? database.changes$.pipe(
      filter((change) => change.type === "inserted" && !!change.partition),
      concatMap((change) => from(database.envelopes(
        { wrapIds: change.wrapIds }, { partition: change.partition! }, { limit: HISTORY },
      )).pipe(catchError((error: unknown) => {
        console.warn("Could not read retained sync activity", error);
        return EMPTY_STREAM;
      }))),
      concatMap(({ rows }) => rows.map(({ rumor, plane }): SyncEvent => ({
        id: rumor.id, kind: rumor.kind, observedAt: Date.now(),
        source: plane.type === "control" ? "Control"
          : plane.type === "guestbook" ? "Membership"
          : plane.channelId ?? plane.type,
      }))),
    ) : EMPTY_STREAM),
    takeUntil(community.disposed$),
  );
}

export function syncActivity$(client: ConcordClient, scope: string) {
  return journalFor(client).pipe(
    map((journal) => journal.get(scope) ?? EMPTY),
    distinctUntilChanged(),
  );
}

/** Keep recent received-event metadata, never diagnostic history or inferred health. */
export function observeConcordSync(client: ConcordClient) {
  const journal = journalFor(client);
  const updates = new Subject<void>();
  const entries = new Map<string, SyncActivity>();
  const subscription = updates.pipe(auditTime(150)).subscribe(() => journal.next(new Map(entries)));

  subscription.add(client.communities$.pipe(
    map((states) => states.flatMap(({ material }) => client.getCommunity(material.community_id) ?? [])),
    distinctUntilChanged(sameItems),
    switchMap((communities) => {
      const activeIds = new Set(communities.map(({ material }) => material.community_id));
      for (const id of entries.keys()) {
        if (!activeIds.has(id)) entries.delete(id);
      }
      updates.next();
      return merge(...communities.map((community) => {
        const communityId = community.material.community_id;
        return communityEvents(community).pipe(map((event) => ({ communityId, event })));
      }));
    }),
  ).subscribe(({ communityId, event }) => {
    const current = entries.get(communityId) ?? EMPTY;
    entries.set(communityId, { ...current, events: [event, ...current.events.slice(0, HISTORY - 1)] });
    updates.next();
  }));

  return () => {
    subscription.unsubscribe();
    journal.complete();
    journals.delete(client);
  };
}
