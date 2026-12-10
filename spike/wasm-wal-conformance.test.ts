// Run from an applesauce-concord checkout (copied to scratch): the SDK envelope conformance suite against Accordion's
// production SQLite settings: one shared physical connection per file, WAL + EXCLUSIVE + synchronous=FULL, on a
// file-backed database (Emscripten's in-memory FS under the `unix` VFS), behind an async driver whose every statement
// resolves on a later macrotask, emulating the worker postMessage hop.
// SQLITE_WASM_NODE=file:///…/node_modules/@sqlite.org/sqlite-wasm/dist/node.mjs deno test -A src/wasm-wal-conformance.test.ts
import { envelopeDatabaseConformance } from "@/client/storage/envelopes/__tests__/conformance.ts";
import type { ConcordEnvelopeDatabaseFactory } from "@/client/storage/envelopes/database.ts";
import { SqliteEnvelopeDatabase } from "@/client/storage/envelopes/sqlite/database.ts";
import type { ConcordSQLiteDatabase, ConcordSQLiteValue } from "@/client/storage/drafts/sqlite/store.ts";

const path: string = Deno.env.get("SQLITE_WASM_NODE")!;
// deno-lint-ignore no-explicit-any
const sqlite3: any = await (await import(path)).default();
let counter = 0;

function open(name: string) {
  const db = new sqlite3.oo1.DB(name);
  db.exec("PRAGMA locking_mode = EXCLUSIVE");
  const mode = db.selectValue("PRAGMA journal_mode = WAL");
  if (mode !== "wal") throw new Error(`journal_mode ${mode}`);
  db.exec("PRAGMA synchronous = FULL; PRAGMA temp_store = MEMORY; PRAGMA journal_size_limit = 4194304");
  // deno-lint-ignore no-explicit-any
  const statements = new Map<string, any>();
  const run = (sql: string, params: ConcordSQLiteValue[]) => {
    let stmt = statements.get(sql);
    if (!stmt) statements.set(sql, stmt = db.prepare(sql));
    const rows: Record<string, unknown>[] = [];
    try {
      if (params.length) stmt.bind(params);
      while (stmt.step()) rows.push(stmt.get({}));
    } finally {
      stmt.reset(true);
    }
    return rows;
  };
  const driver: ConcordSQLiteDatabase = {
    execute: (sql, params = []) =>
      new Promise((resolve, reject) =>
        setTimeout(() => {
          try {
            resolve(run(sql, params));
          } catch (error) {
            reject(error);
          }
        }, 0)
      ),
  };
  return { db, driver, statements };
}

envelopeDatabaseConformance("SQLite WASM WAL exclusive shared connection", (): ConcordEnvelopeDatabaseFactory => {
  const run = ++counter;
  const opened = new Map<string, ReturnType<typeof open> & { refs: number }>();
  return (accountPubkey, communityId) => {
    const key = JSON.stringify([accountPubkey, communityId]);
    const connection = opened.get(key) ?? { ...open(`/conf-${run}-${encodeURIComponent(key)}.db`), refs: 0 };
    opened.set(key, connection);
    connection.refs++;
    return new class extends SqliteEnvelopeDatabase {
      private closing?: Promise<void>;
      override close(): Promise<void> {
        return this.closing ??= super.close().then(() => {
          if (--connection.refs === 0) {
            opened.delete(key);
            for (const stmt of connection.statements.values()) stmt.finalize();
            connection.db.close();
          }
        });
      }
    }(connection.driver, { accountPubkey, communityId });
  };
});
