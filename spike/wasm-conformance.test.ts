// Spike: run the SDK envelope conformance suite against SQLite WASM (the same build Accordion ships) through an
// ASYNC driver whose every statement resolves on a later macrotask, emulating a worker postMessage round trip.
import { envelopeDatabaseConformance } from "@/client/storage/envelopes/__tests__/conformance.ts";
import type { ConcordEnvelopeDatabaseFactory } from "@/client/storage/envelopes/database.ts";
import { SqliteEnvelopeDatabase } from "@/client/storage/envelopes/sqlite/database.ts";
import type { ConcordSQLiteDatabase, ConcordSQLiteValue } from "@/client/storage/drafts/sqlite/store.ts";

const path: string =
  "file:///home/robert/Projects/accordion/.claude/worktrees/agent-ac1067a9caa5998b0/node_modules/@sqlite.org/sqlite-wasm/dist/node.mjs";
// deno-lint-ignore no-explicit-any
const sqlite3: any = await (await import(path)).default();

// deno-lint-ignore no-explicit-any
function open(): { db: any; driver: ConcordSQLiteDatabase } {
  const db = new sqlite3.oo1.DB(":memory:");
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
  return { db, driver };
}

envelopeDatabaseConformance("SQLite WASM async", (): ConcordEnvelopeDatabaseFactory => {
  const opened = new Map<string, ReturnType<typeof open> & { refs: number }>();
  return (accountPubkey, communityId) => {
    const key = JSON.stringify([accountPubkey, communityId]);
    const connection = opened.get(key) ?? { ...open(), refs: 0 };
    opened.set(key, connection);
    connection.refs++;
    return new class extends SqliteEnvelopeDatabase {
      private closing?: Promise<void>;
      override close(): Promise<void> {
        return this.closing ??= super.close().then(() => {
          if (--connection.refs === 0) {
            opened.delete(key);
            connection.db.close();
          }
        });
      }
    }(connection.driver, { accountPubkey, communityId });
  };
});
