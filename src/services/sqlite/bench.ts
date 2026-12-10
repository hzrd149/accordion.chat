/** Spike benchmark: memory vs IndexedDB vs SQLite WASM envelope databases through the public SDK API. */
import { Envelopes } from "@applesauce/concord";
import { createSqliteEnvelopeDatabaseFactory, openSqliteEnvelopeConnection, sqliteWorker } from "./envelopes";

type Kind = "memory" | "indexeddb" | "sqlite";
type Database = Envelopes.ConcordEnvelopeDatabase;
type Envelope = Parameters<Database["put"]>[0][number];

function factory(kind: Kind): Envelopes.ConcordEnvelopeDatabaseFactory {
  if (kind === "memory") return Envelopes.createMemoryEnvelopeDatabaseFactory();
  if (kind === "indexeddb") return Envelopes.createIndexedDBEnvelopeDatabaseFactory({ prefix: "bench" });
  return createSqliteEnvelopeDatabaseFactory(new URLSearchParams(location.search).get("pragmas") ?? undefined);
}

const hex = (n: number, width = 64) => n.toString(16).padStart(width, "0");

function envelope(partition: string, n: number, channelId: string): Envelope {
  const author = hex(n % 40);
  const wrapId = hex(1_000_000 + n), rumorId = hex(2_000_000 + n);
  const created = 1_700_000_000 + n;
  const event = { pubkey: author, created_at: created, tags: [], content: "", sig: "0".repeat(128) };
  return {
    partition, wrapId, wrapKind: 1059, wrapAddress: hex(7), wrapCreatedAt: created,
    wrap: { ...event, id: wrapId, pubkey: hex(7), kind: 1059, content: "x".repeat(600) },
    seal: { ...event, id: hex(3_000_000 + n), kind: 13 },
    sealKind: 13,
    rumor: {
      id: rumorId, pubkey: author, kind: 9, created_at: created,
      tags: [["channel", channelId]], content: `message ${n} `.repeat(8),
    },
    rumorId, author, ms: created * 1000, receivedAt: Date.now(), size: 1200,
    plane: { type: "channel", channelId, epoch: 1 },
    sources: [{ rootId: hex(9), rootEpoch: 1, controlAddress: hex(8) }],
    relays: [{ url: "wss://relay.example", type: "returned" }],
  } as Envelope;
}

const time = async <T>(work: () => Promise<T>): Promise<[number, T]> => {
  const start = performance.now();
  const result = await work();
  return [Math.round(performance.now() - start), result];
};

export async function runBench(kind: Kind, n = 10_000, batch = 100, channels = 10, singles = 200) {
  const db = factory(kind)(hex(1), `bench-${kind}-${Date.now()}`);
  const out: Record<string, number | string> = { kind, n };
  try {
    const [openMs, lease] = await time(() => db.openPartition("channels"));
    out.openMs = openMs;
    const rows = Array.from({ length: n }, (_, i) => envelope(lease.partition, i, `c${i % channels}`));
    out.putBatchMs = (await time(async () => {
      for (let i = 0; i < rows.length; i += batch) await db.put(rows.slice(i, i + batch), lease);
    }))[0];
    out.putPerEnvelopeUs = Math.round(out.putBatchMs * 1000 / n);
    // Single-envelope transactions, as live ingestion often delivers them.
    const extra = Array.from({ length: singles }, (_, i) => envelope(lease.partition, n + i, "c0"));
    const [singleMs] = await time(async () => { for (const row of extra) await db.put([row], lease); });
    out.putSingleAvgMs = +(singleMs / singles).toFixed(2);
    const scope = { ...lease, channelId: "c3", order: "protocol" as const };
    out.timelinePage50Ms = (await time(() => db.rumors({ kinds: [9] }, scope, { limit: 50 })))[0];
    out.timeline10PagesMs = (await time(async () => {
      let cursor: string | undefined;
      for (let i = 0; i < 10; i++) cursor = (await db.rumors({ kinds: [9] }, scope, { limit: 50, cursor })).cursor;
    }))[0];
    const [countMs, count] = await time(() => db.count({ kinds: [9] }, { ...lease, channelId: "c3" }));
    out.countChannelMs = countMs; out.count = count;
    const ids = rows.slice(0, 500).map((row) => row.wrapId);
    out.has500Ms = (await time(() => db.has(ids, lease)))[0];
    out.latestByAuthorMs = (await time(() => db.latest({ kinds: [9] }, lease, "author", { limit: 40 })))[0];
    out.envelopesPage200Ms = (await time(() => db.envelopes({}, { ...lease, channelId: "c5" }, { limit: 200 })))[0];
    await db.drop();
  } catch (error) {
    out.error = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  } finally {
    await db.close();
  }
  return out;
}

/** Bare postMessage round trip: sequential `SELECT 1` statements on an open connection. */
export async function roundTrips(count = 2000) {
  const connection = await openSqliteEnvelopeConnection(`/bench/rt-${Date.now()}.sqlite3`);
  const start = performance.now();
  for (let i = 0; i < count; i++) await connection.execute("SELECT 1");
  const perUs = Math.round((performance.now() - start) * 1000 / count);
  await connection.close();
  return perUs;
}

/** Crash test: commit transactions forever on the production pragmas until the browser is killed. */
async function crashWriter(name = "/bench/crash.sqlite3") {
  const connection = await openSqliteEnvelopeConnection(name);
  await connection.execute("CREATE TABLE IF NOT EXISTS t (id INTEGER PRIMARY KEY, batch INTEGER, body TEXT)");
  await connection.execute("CREATE INDEX IF NOT EXISTS t_batch ON t (batch)");
  let batch = Number((await connection.execute("SELECT max(batch) AS b FROM t"))[0]?.b ?? 0);
  const body = "y".repeat(1500);
  (globalThis as { crashBatches?: number }).crashBatches = 0;
  void (async () => {
    for (;;) {
      batch++;
      await connection.execute("BEGIN IMMEDIATE");
      for (let i = 0; i < 40; i++) await connection.execute("INSERT INTO t (batch, body) VALUES (?, ?)", [batch, body]);
      // Churn: delete an old batch so pages are rewritten, not only appended.
      await connection.execute("DELETE FROM t WHERE batch = ?", [batch - 20]);
      await connection.execute("COMMIT");
      (globalThis as { crashBatches?: number }).crashBatches!++;
    }
  })();
}

/** After a crash: integrity check plus whole-batch atomicity (every batch has 0 or 40 rows). */
async function crashCheck(name = "/bench/crash.sqlite3") {
  const connection = await openSqliteEnvelopeConnection(name);
  await connection.execute("CREATE TABLE IF NOT EXISTS t (id INTEGER PRIMARY KEY, batch INTEGER, body TEXT)");
  const integrity = (await connection.execute("PRAGMA integrity_check")).map((row) => Object.values(row)[0]);
  const partial = await connection.execute("SELECT batch, count(*) AS n FROM t GROUP BY batch HAVING n != 40");
  const [{ rows, batches }] = await connection.execute("SELECT count(*) AS rows, count(DISTINCT batch) AS batches FROM t") as { rows: number; batches: number }[];
  await connection.close();
  return { integrity, partial: partial.length, rows, batches };
}

Object.assign(globalThis, { runBench, roundTrips, crashWriter, crashCheck,sqliteProbe: () => sqliteWorker().request({ type: "probe" }), sqliteInfo: () => sqliteWorker().request({ type: "info" }) });
