import { Envelopes } from "@applesauce/concord";
import type { ConcordCommunity, Rumor } from "@applesauce/concord";
import { auditTime, BehaviorSubject, catchError, defer, distinctUntilChanged, EMPTY, from, map, merge, startWith, switchMap, takeUntil } from "rxjs";

type Database = Envelopes.ConcordEnvelopeDatabase;
const databases = new BehaviorSubject<ReadonlyMap<string, Database>>(new Map());
const key = (account: string, community: string) => JSON.stringify([account, community]);

/** Track SDK-owned connections for read-only developer inspection, not message rendering. */
export function createConcordEnvelopeFactory() {
  const create = Envelopes.createIndexedDBEnvelopeDatabaseFactory();
  const owned = new Map<string, Database>();
  const factory: Envelopes.ConcordEnvelopeDatabaseFactory = (account, community) => {
    const database = create(account, community);
    const id = key(account, community);
    owned.set(id, database);
    databases.next(new Map(databases.value).set(id, database));
    return database;
  };
  return {
    factory,
    // Concord owns and closes each connection; only release our inspection references.
    dispose() {
      const next = new Map(databases.value);
      for (const [id, database] of owned) if (next.get(id) === database) next.delete(id);
      owned.clear();
      databases.next(next);
    },
  };
}

/** Observe the current SDK connection without opening another database or relay subscription. */
export function communityEnvelopeDatabase$(community: ConcordCommunity) {
  return databases.pipe(
    map((current) => current.get(key(community.pubkey, community.communityId))),
    distinctUntilChanged(),
    takeUntil(community.disposed$),
  );
}

/** Raw retained evidence for developer tools only; never a substitute for channel visibility APIs. */
export function observePlaneRumors(community: ConcordCommunity | undefined, plane: "control" | "guestbook") {
  if (!community) return EMPTY;
  return communityEnvelopeDatabase$(community).pipe(switchMap((database) => database
    ? merge(database.changes$, community.epoch$).pipe(
      startWith(undefined),
      auditTime(150),
      switchMap(() => defer(() => from(readPlane(database, plane, community.material.root_epoch))).pipe(
        catchError((error: unknown) => {
          console.warn("Could not read retained developer evidence", error);
          return EMPTY;
        }),
      )),
    )
    : EMPTY), takeUntil(community.disposed$));
}

async function readPlane(database: Database, planeType: "control" | "guestbook", epoch: number) {
  const rumors = new Map<string, Rumor>();
  let partitionsCursor: string | undefined;
  do {
    const partitions = await database.partitions({ limit: 100, cursor: partitionsCursor });
    for (const partition of partitions.rows) {
      if (partition.state !== "open") continue;
      let cursor: string | undefined;
      do {
        const page = await database.rumors({}, {
          partition: partition.partition, generation: partition.generation, planeType,
          ...(planeType === "guestbook" ? { epoch } : {}),
        }, { limit: 200, cursor });
        for (const rumor of page.rows) rumors.set(rumor.id, rumor);
        cursor = page.cursor;
      } while (cursor);
    }
    partitionsCursor = partitions.cursor;
  } while (partitionsCursor);
  return [...rumors.values()].sort((a, b) => b.created_at - a.created_at || a.id.localeCompare(b.id));
}
