/// <reference lib="webworker" />
/**
 * Dedicated worker owning every SQLite connection on the `opfs-sahpool` VFS. The pool holds exclusive OPFS sync
 * access handles, so only one worker per origin can have it installed (the app's single-tab lock guarantees that).
 *
 * Durability: WAL with `synchronous=FULL`. WAL on this VFS needs `locking_mode=EXCLUSIVE` (no shared memory), and an
 * exclusive connection locks out any second connection to the same file, so each file has ONE physical connection
 * shared by every adapter the SDK opens for that account/community. That is safe because the SDK runs all adapters of
 * one account/community through one transaction lane, so their statements never interleave inside a transaction.
 */
import sqlite3InitModule, { type Database, type PreparedStatement, type SAHPoolUtil, type Sqlite3Static } from "@sqlite.org/sqlite-wasm";
import type { SqliteFileEntry, SqliteRequest, SqliteResponse, SqliteValue } from "./protocol";

declare const self: DedicatedWorkerGlobalScope;

interface Connection {
  db: Database;
  name: string;
  refs: number;
  statements: Map<string, PreparedStatement>;
}

/** Corruption-safe on crash and power loss; FULL also makes each commit durable, like IndexedDB "strict". */
const PRAGMAS = [
  // Must precede anything else on the connection for WAL to work without shared memory.
  "PRAGMA locking_mode = EXCLUSIVE",
  "PRAGMA journal_mode = WAL",
  "PRAGMA synchronous = FULL",
  "PRAGMA temp_store = MEMORY",
  // Keep a reused WAL from holding on to space after checkpoints.
  "PRAGMA journal_size_limit = 4194304",
];
const statementCacheSize = 128;
/** Free slots kept after deleting files; new communities reserve more on open. */
const headroom = 6;
const connections = new Map<string, Connection>();
const handles = new Map<number, Connection>();
/** Files opened at any point in this worker's lifetime: never treated as stale orphans. */
const touched = new Set<string>();
const stats = { statements: 0, execMs: 0, commits: 0, commitMs: 0 };
let pragmaOverride: string | undefined;
let journalMode = "";
let nextHandle = 1;

const sqlite3Ready: Promise<Sqlite3Static> = sqlite3InitModule();
let poolReady: Promise<SAHPoolUtil> | undefined;

/** A previous page's worker may still hold the handles for a moment after reload or hand-off: retry briefly. */
async function installPool(): Promise<SAHPoolUtil> {
  const sqlite3 = await sqlite3Ready;
  let lastError: unknown;
  for (let attempt = 0; attempt < 8; attempt++) {
    try {
      return await sqlite3.installOpfsSAHPoolVfs({
        name: "accordion-sahpool",
        directory: "/accordion-sqlite",
        initialCapacity: 8,
        // Leave the pool's files untouched if the handles are still held elsewhere.
        preserveOnInitFailure: true,
        ...(attempt ? { forceReinitIfPreviouslyFailed: true } : {}),
      } as Parameters<Sqlite3Static["installOpfsSAHPoolVfs"]>[0]);
    } catch (error) {
      lastError = error;
      if (!(error instanceof Error) || error.name !== "NoModificationAllowedError") break;
      await new Promise((resolve) => setTimeout(resolve, 100 * 2 ** Math.min(attempt, 4)));
    }
  }
  throw lastError;
}

const pool = () => poolReady ??= installPool();
const isSidecar = (name: string) => name.endsWith("-wal") || name.endsWith("-journal");

function statement(connection: Connection, sql: string): PreparedStatement {
  let stmt = connection.statements.get(sql);
  if (stmt) {
    connection.statements.delete(sql);
    connection.statements.set(sql, stmt);
    return stmt;
  }
  stmt = connection.db.prepare(sql);
  connection.statements.set(sql, stmt);
  if (connection.statements.size > statementCacheSize) {
    const [oldest, evicted] = connection.statements.entries().next().value!;
    connection.statements.delete(oldest);
    evicted.finalize();
  }
  return stmt;
}

function execute(connection: Connection, sql: string, params: SqliteValue[]): Record<string, unknown>[] {
  const stmt = statement(connection, sql);
  const rows: Record<string, unknown>[] = [];
  try {
    if (params.length) stmt.bind(params);
    while (stmt.step()) rows.push(stmt.get({}) as Record<string, unknown>);
  } finally {
    stmt.reset(true);
  }
  return rows;
}

function configure(db: Database) {
  if (pragmaOverride) {
    db.exec(pragmaOverride);
    return;
  }
  db.exec(PRAGMAS[0]);
  const mode = String(db.selectValue(PRAGMAS[1]) ?? "").toLowerCase();
  // Without WAL, fall back to a rollback journal, which is equally corruption-safe with synchronous=FULL.
  if (mode !== "wal") db.exec("PRAGMA journal_mode = DELETE");
  journalMode = mode === "wal" ? "wal" : "delete";
  for (const pragma of PRAGMAS.slice(2)) db.exec(pragma);
}

async function openConnection(name: string): Promise<Connection> {
  const existing = connections.get(name);
  if (existing) return existing;
  const util = await pool();
  // Every stored file holds a slot; a new database plus its WAL needs two more, plus headroom.
  await util.reserveMinimumCapacity(Number(util.getFileCount()) + 2 + headroom);
  const db = new util.OpfsSAHPoolDb(name);
  try { configure(db); }
  catch (error) { db.close(); throw error; }
  const connection: Connection = { db, name, refs: 0, statements: new Map() };
  connections.set(name, connection);
  touched.add(name);
  return connection;
}

function closeConnection(connection: Connection) {
  connections.delete(connection.name);
  for (const stmt of connection.statements.values()) {
    try { stmt.finalize(); } catch { /* Closing below releases it. */ }
  }
  connection.statements.clear();
  // Closing the last connection checkpoints the WAL into the database file and removes it.
  connection.db.close();
}

/** After a failed ROLLBACK the transaction state is unknown: reopen so SQLite recovers from the durable WAL. */
async function resetConnection(connection: Connection) {
  const refs = [...handles].filter(([, value]) => value === connection).map(([id]) => id);
  try { closeConnection(connection); } catch { /* Recovery happens on reopen. */ }
  const fresh = await openConnection(connection.name);
  fresh.refs = refs.length;
  for (const id of refs) handles.set(id, fresh);
}

async function reclaim(util: SAHPoolUtil) {
  const free = util.getCapacity() - Number(util.getFileCount());
  if (free > headroom * 2) await util.reduceCapacity(free - headroom);
}

async function handle(request: SqliteRequest): Promise<unknown> {
  switch (request.type) {
    case "init": {
      const util = await pool();
      const name = "/accordion-probe.sqlite3";
      const connection = await openConnection(name);
      try {
        execute(connection, "CREATE TABLE IF NOT EXISTS probe (value TEXT)", []);
        execute(connection, "INSERT INTO probe (value) VALUES (?)", ["ok"]);
        const [row] = execute(connection, "SELECT value FROM probe LIMIT 1", []);
        if (row?.value !== "ok") throw new Error("SQLite probe read back the wrong value");
      } finally {
        closeConnection(connection);
        util.unlink(name);
        touched.delete(name);
      }
      return { journalMode, capacity: util.getCapacity(), files: Number(util.getFileCount()) };
    }
    case "info": {
      const util = await pool();
      return { capacity: util.getCapacity(), files: util.getFileNames(), open: [...connections.keys()], journalMode, ...stats };
    }
    case "probe": {
      // Raw OPFS sync-access-handle cost, independent of SQLite (benchmark page only).
      const root = await navigator.storage.getDirectory();
      const file = await root.getFileHandle("accordion-probe.bin", { create: true });
      const sah = await file.createSyncAccessHandle();
      const page = new Uint8Array(4096).fill(7);
      let t = performance.now();
      for (let i = 0; i < 1000; i++) sah.write(page, { at: i * 4096 });
      const write4kUs = Math.round((performance.now() - t) * 1000 / 1000);
      t = performance.now();
      for (let i = 0; i < 50; i++) { sah.write(page, { at: i * 4096 }); sah.flush(); }
      const writeFlushMs = +((performance.now() - t) / 50).toFixed(2);
      sah.close();
      await root.removeEntry("accordion-probe.bin");
      return { write4kUs, writeFlushMs };
    }
    case "open": {
      if (request.pragmas) pragmaOverride = request.pragmas;
      const connection = await openConnection(request.name);
      connection.refs++;
      const id = nextHandle++;
      handles.set(id, connection);
      return id;
    }
    case "exec": {
      const connection = handles.get(request.db);
      if (!connection) throw new Error("SQLite connection is closed");
      const start = performance.now();
      try {
        return execute(connection, request.sql, request.params);
      } catch (error) {
        if (/^\s*ROLLBACK/i.test(request.sql)) await resetConnection(connection);
        throw error;
      } finally {
        const elapsed = performance.now() - start;
        stats.statements++;
        stats.execMs += elapsed;
        if (request.sql === "COMMIT") { stats.commits++; stats.commitMs += elapsed; }
      }
    }
    case "close": {
      const connection = handles.get(request.db);
      if (!connection) return null;
      handles.delete(request.db);
      if (--connection.refs <= 0 && connections.get(connection.name) === connection) closeConnection(connection);
      return null;
    }
    case "list": {
      const util = await pool();
      return util.getFileNames()
        .filter((name) => name.startsWith(request.prefix) && !isSidecar(name))
        .map((name): SqliteFileEntry => ({ name, open: connections.has(name), touched: touched.has(name) }));
    }
    case "unlink": {
      const util = await pool();
      const wanted = request.names ? new Set(request.names) : undefined;
      const removed: string[] = [];
      const busy: string[] = [];
      for (const name of util.getFileNames()) {
        if (!name.startsWith(request.prefix)) continue;
        const base = name.replace(/-(wal|journal)$/, "");
        if (wanted && !wanted.has(base)) continue;
        // Never delete a file (or its WAL) out from under an open connection.
        if (connections.has(base)) {
          if (!isSidecar(name)) busy.push(name);
          continue;
        }
        if (util.unlink(name) && !isSidecar(name)) removed.push(name);
      }
      await reclaim(util);
      return { removed, busy };
    }
    case "shutdown": {
      for (const connection of [...connections.values()]) closeConnection(connection);
      handles.clear();
      if (poolReady) (await poolReady).pauseVfs();
      return null;
    }
  }
}

// Requests run strictly in arrival order: a connection's statements must never overtake each other.
let queue: Promise<unknown> = Promise.resolve();
self.onmessage = (event: MessageEvent<SqliteRequest>) => {
  const request = event.data;
  queue = queue.then(() => handle(request)).then(
    (result) => self.postMessage({ id: request.id, ok: true, result } satisfies SqliteResponse),
    (error: unknown) => {
      const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      const code = (error as { resultCode?: number } | null)?.resultCode;
      self.postMessage({ id: request.id, ok: false, error: message, code } satisfies SqliteResponse);
    },
  );
};
