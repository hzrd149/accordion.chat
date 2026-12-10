/// <reference lib="webworker" />
/**
 * Dedicated worker owning every SQLite connection on the `opfs-sahpool` VFS. The pool holds exclusive OPFS sync
 * access handles, so only one worker per origin can have it installed at a time (no COOP/COEP needed).
 */
import sqlite3InitModule, { type Database, type PreparedStatement, type SAHPoolUtil } from "@sqlite.org/sqlite-wasm";
import type { SqliteRequest, SqliteResponse, SqliteValue } from "./protocol";

declare const self: DedicatedWorkerGlobalScope;

interface Connection {
  db: Database;
  name: string;
  statements: Map<string, PreparedStatement>;
}

const statementCacheSize = 128;
const connections = new Map<number, Connection>();
const stats = { statements: 0, execMs: 0, commits: 0, commitMs: 0 };
const bySql = new Map<string, { n: number; ms: number }>();
let pragmas = "PRAGMA journal_mode = DELETE; PRAGMA synchronous = NORMAL; PRAGMA temp_store = MEMORY;";
let nextHandle = 1;

const sqlite3Ready = sqlite3InitModule();
const ready: Promise<{ pool: SAHPoolUtil }> = (async () => {
  const sqlite3 = await sqlite3Ready;
  const pool = await sqlite3.installOpfsSAHPoolVfs({
    name: "accordion-sahpool",
    directory: "/accordion-sqlite",
    initialCapacity: 8,
    // Leave the pool untouched if another tab already holds the access handles.
    preserveOnInitFailure: true,
  });
  return { pool };
})();

function statement(connection: Connection, sql: string): PreparedStatement {
  let stmt = connection.statements.get(sql);
  if (stmt) {
    // Refresh LRU order.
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

async function handle(request: SqliteRequest): Promise<unknown> {
  const { pool } = await ready;
  switch (request.type) {
    case "probe": {
      // Raw OPFS sync-access-handle cost, independent of SQLite.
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
      // Simple SQLite autocommit inserts on the pool vs in memory.
      const timeInserts = (db: Database) => {
        db.exec("PRAGMA synchronous = NORMAL; CREATE TABLE IF NOT EXISTS t (x TEXT)");
        const start = performance.now();
        for (let i = 0; i < 100; i++) db.exec({ sql: "INSERT INTO t VALUES (?)", bind: ["x".repeat(2000)] });
        const ms = +((performance.now() - start) / 100).toFixed(2);
        db.close();
        return ms;
      };
      const poolTxMs = timeInserts(new pool.OpfsSAHPoolDb(`/probe-${Date.now()}.sqlite3`));
      const memoryTxMs = timeInserts(new (await sqlite3Ready).oo1.DB(":memory:"));
      return { write4kUs, writeFlushMs, poolTxMs, memoryTxMs };
    }
    case "info":
      return { capacity: pool.getCapacity(), files: pool.getFileNames(), pragmas, ...stats,
        top: [...bySql].sort((a, b) => b[1].ms - a[1].ms).slice(0, 12).map(([sql, { n, ms }]) => `${Math.round(ms)}ms/${n} ${sql}`) };
    case "open": {
      // Each database plus its rollback journal needs a slot; keep headroom for new communities.
      // Every stored file (open or not) holds a slot; reserve one more file plus a journal and headroom.
      await pool.reserveMinimumCapacity(Number(pool.getFileCount()) + connections.size + 6);
      const db = new pool.OpfsSAHPoolDb(request.name);
      // sahpool has no shared memory, so no WAL; a memory journal would lose atomicity on crash.
      if (request.pragmas) pragmas = request.pragmas;
      db.exec(pragmas);
      const id = nextHandle++;
      connections.set(id, { db, name: request.name, statements: new Map() });
      return id;
    }
    case "exec": {
      const connection = connections.get(request.db);
      if (!connection) throw new Error("SQLite connection is closed");
      const start = performance.now();
      try {
        return execute(connection, request.sql, request.params);
      } finally {
        const elapsed = performance.now() - start;
        stats.statements++;
        stats.execMs += elapsed;
        const key = request.sql.replace(/\s+/g, " ").slice(0, 90);
        const entry = bySql.get(key) ?? { n: 0, ms: 0 };
        entry.n++; entry.ms += elapsed; bySql.set(key, entry);
        if (request.sql === "COMMIT") { stats.commits++; stats.commitMs += elapsed; }
      }
    }
    case "close": {
      const connection = connections.get(request.db);
      if (!connection) return null;
      connections.delete(request.db);
      for (const stmt of connection.statements.values()) stmt.finalize();
      connection.db.close();
      return null;
    }
  }
}

self.onmessage = (event: MessageEvent<SqliteRequest>) => {
  const request = event.data;
  // Messages are handled strictly in order per connection: `handle` only awaits `ready`, which settles once.
  handle(request).then(
    (result) => self.postMessage({ id: request.id, ok: true, result } satisfies SqliteResponse),
    (error: unknown) => {
      const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      const code = (error as { resultCode?: number } | null)?.resultCode;
      self.postMessage({ id: request.id, ok: false, error: message, code } satisfies SqliteResponse);
    },
  );
};
