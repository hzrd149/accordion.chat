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
let nextHandle = 1;

const ready: Promise<{ pool: SAHPoolUtil }> = (async () => {
  const sqlite3 = await sqlite3InitModule();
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
    case "info":
      return { capacity: pool.getCapacity(), files: pool.getFileNames() };
    case "open": {
      // Each database plus its rollback journal needs a slot; keep headroom for new communities.
      await pool.reserveMinimumCapacity((connections.size + 1) * 2 + 4);
      const db = new pool.OpfsSAHPoolDb(request.name);
      // sahpool has no shared memory, so no WAL; a memory journal would lose atomicity on crash.
      db.exec("PRAGMA journal_mode = DELETE; PRAGMA synchronous = NORMAL; PRAGMA temp_store = MEMORY;");
      const id = nextHandle++;
      connections.set(id, { db, name: request.name, statements: new Map() });
      return id;
    }
    case "exec": {
      const connection = connections.get(request.db);
      if (!connection) throw new Error("SQLite connection is closed");
      return execute(connection, request.sql, request.params);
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
