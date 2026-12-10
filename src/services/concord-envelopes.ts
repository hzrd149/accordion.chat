import { Envelopes } from "@applesauce/concord";
import type { ConcordCommunity, DecodedEvent, Rumor } from "@applesauce/concord";
import { createSqliteEnvelopeDatabaseFactory } from "./sqlite/envelopes";
import type { EnvelopeBackend } from "./envelope-backend";
import { auditTime, BehaviorSubject, catchError, defer, distinctUntilChanged, EMPTY, from, map, merge, startWith, switchMap, takeUntil } from "rxjs";

type Database = Envelopes.ConcordEnvelopeDatabase;
const databases = new BehaviorSubject<ReadonlyMap<string, Database>>(new Map());
const key = (account: string, community: string) => JSON.stringify([account, community]);

/**
 * The session's envelope factory (SQLite or IndexedDB, chosen once at startup). Tracks SDK-owned connections for
 * read-only developer inspection, which reads either backend through the same public database interface.
 */
export function createConcordEnvelopeFactory(backend: EnvelopeBackend) {
  const create = backend === "sqlite"
    ? createSqliteEnvelopeDatabaseFactory()
    : Envelopes.createIndexedDBEnvelopeDatabaseFactory();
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

/**
 * Every retained control envelope as decoded events, grouped by the control address that
 * delivered it. The Epochs audit maps each address back to its held epoch.
 */
export function observeControlByAddress(community: ConcordCommunity | undefined) {
  if (!community) return EMPTY;
  return communityEnvelopeDatabase$(community).pipe(switchMap((database) => database
    ? merge(database.changes$, community.epoch$).pipe(
      startWith(undefined),
      auditTime(300),
      switchMap(() => defer(() => from(readControlByAddress(database))).pipe(
        catchError((error: unknown) => {
          console.warn("Could not read retained control envelopes", error);
          return EMPTY;
        }),
      )),
    )
    : EMPTY), takeUntil(community.disposed$));
}

async function readControlByAddress(database: Database): Promise<Map<string, DecodedEvent[]>> {
  const byAddress = new Map<string, Map<string, DecodedEvent>>();
  let partitionsCursor: string | undefined;
  do {
    const partitions = await database.partitions({ limit: 100, cursor: partitionsCursor });
    for (const partition of partitions.rows) {
      if (partition.state !== "open") continue;
      let cursor: string | undefined;
      do {
        const page = await database.envelopes({}, {
          partition: partition.partition, generation: partition.generation, planeType: "control",
        }, { limit: 200, cursor });
        for (const row of page.rows) {
          const events = byAddress.get(row.wrapAddress) ?? new Map<string, DecodedEvent>();
          if (!events.has(row.rumorId)) {
            events.set(row.rumorId, {
              rumor: row.rumor,
              author: row.author,
              wrapId: row.wrapId,
              wrapAuthor: row.wrapAddress,
              sealKind: row.sealKind,
              ms: row.ms,
              seal: row.seal,
            });
          }
          byAddress.set(row.wrapAddress, events);
        }
        cursor = page.cursor;
      } while (cursor);
    }
    partitionsCursor = partitions.cursor;
  } while (partitionsCursor);
  return new Map([...byAddress].map(([address, events]) => [address, [...events.values()]]));
}
