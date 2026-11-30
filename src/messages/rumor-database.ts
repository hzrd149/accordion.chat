import type { IAsyncEventDatabase } from "applesauce-core";
import { isReplaceable, type Rumor } from "applesauce-core/helpers/event";
import { matchFilter, type Filter } from "applesauce-core/helpers/filter";
import { getEventsForFilter, getEventTags, openDB } from "nostr-idb/database";
import type { NostrIDBDatabase } from "nostr-idb/database";

function wireRumor({ id, pubkey, kind, created_at, content, tags }: Rumor): Rumor {
  return { id, pubkey, kind, created_at, content, tags };
}

/** DM-only plaintext database, retaining the previous Concord adapter's name and row format. */
export class MessageRumorDatabase implements IAsyncEventDatabase<Rumor> {
  private opening?: Promise<NostrIDBDatabase>;
  private readonly pending = new Set<Promise<unknown>>();
  private closing?: Promise<void>;
  private readonly name: string;

  constructor(name: string) { this.name = name; }

  private open() {
    return this.opening ??= openDB(this.name, {
      blocking: () => { void this.close(); },
    });
  }

  private run<T>(operation: (db: NostrIDBDatabase) => Promise<T>): Promise<T> {
    if (this.closing) return Promise.reject(new Error("Message database is closed"));
    const result = this.open().then(operation);
    this.pending.add(result);
    void result.then(() => this.pending.delete(result), () => this.pending.delete(result));
    return result;
  }

  /** Store only wire fields, and resolve only after the transaction commits. */
  add(rumor: Rumor): Promise<Rumor> {
    return this.run(async (db) => {
      const tx = db.transaction("events", "readwrite");
      void tx.done.catch(() => {});
      const existing = await tx.store.get(rumor.id);
      if (!existing) {
        const event = wireRumor(rumor);
        await tx.store.put({ event, tags: getEventTags(event) }, event.id);
      }
      await tx.done;
      return existing ? existing.event as Rumor : rumor;
    });
  }

  getEvent(id: string): Promise<Rumor | undefined> {
    return this.run(async (db) => (await db.get("events", id))?.event as Rumor | undefined);
  }

  async hasEvent(id: string) { return !!await this.getEvent(id); }

  getByFilters(filters: Filter | Filter[]): Promise<Rumor[]> {
    return this.run((db) => this.query(db, filters));
  }

  private async query(db: NostrIDBDatabase, filters: Filter | Filter[]): Promise<Rumor[]> {
    const selected = new Map<string, Rumor>();
    for (const filter of Array.isArray(filters) ? filters : [filters]) {
      if (filter.search || filter.limit === 0) continue;
      // Retained rows are keyed by rumor ID, not a replaceable coordinate.
      const events = filter.ids
        ? (await Promise.all(filter.ids.map((id) => db.get("events", id))))
          .flatMap((row) => row ? [row.event as Rumor] : [])
        : await getEventsForFilter<Rumor>(db, { since: 0, ...filter, limit: undefined });
      const matches = events.filter((event) => matchFilter(filter, event))
        .sort((a, b) => b.created_at - a.created_at || a.id.localeCompare(b.id));
      for (const event of filter.limit === undefined ? matches : matches.slice(0, filter.limit)) {
        selected.set(event.id, wireRumor(event));
      }
    }
    return [...selected.values()].sort((a, b) => b.created_at - a.created_at || a.id.localeCompare(b.id));
  }

  getTimeline(filters: Filter | Filter[]) { return this.getByFilters(filters); }

  async getReplaceableHistory(kind: number, pubkey: string, identifier?: string) {
    if (!isReplaceable(kind)) return undefined;
    const events = (await this.getByFilters({ kinds: [kind], authors: [pubkey] }))
      .filter((event) => (event.tags.find((tag) => tag[0] === "d")?.[1] ?? "") === (identifier ?? ""));
    return events.length ? events : undefined;
  }

  async getReplaceable(kind: number, pubkey: string, identifier?: string) {
    return (await this.getReplaceableHistory(kind, pubkey, identifier))?.[0];
  }

  async hasReplaceable(kind: number, pubkey: string, identifier?: string) {
    return !!await this.getReplaceable(kind, pubkey, identifier);
  }

  remove(event: string | Rumor): Promise<boolean> {
    return this.run(async (db) => {
      const id = typeof event === "string" ? event : event.id;
      const tx = db.transaction("events", "readwrite");
      void tx.done.catch(() => {});
      const exists = (await tx.store.count(id)) > 0;
      await tx.store.delete(id);
      await tx.done;
      return exists;
    });
  }

  removeByFilters(filters: Filter | Filter[]): Promise<number> {
    return this.run(async (db) => {
      const events = await this.query(db, filters);
      const tx = db.transaction("events", "readwrite");
      void tx.done.catch(() => {});
      let removed = 0;
      for (const event of events) {
        if (await tx.store.count(event.id)) {
          await tx.store.delete(event.id);
          removed++;
        }
      }
      await tx.done;
      return removed;
    });
  }

  /** Reject late work and drain accepted operations before releasing the connection. */
  close(): Promise<void> {
    return this.closing ??= Promise.allSettled([...this.pending]).then(async () => {
      (await this.opening)?.close();
    });
  }
}
