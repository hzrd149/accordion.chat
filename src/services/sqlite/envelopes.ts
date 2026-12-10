/**
 * Concord envelope history on SQLite WASM (`opfs-sahpool`) through the SDK's public SQLite seam. One worker owns every
 * connection; one database file per account and community.
 */
import { Envelopes } from "@applesauce/concord";
import type { SqliteFileEntry, SqliteRequest, SqliteResponse, SqliteValue } from "./protocol";

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

export interface SqliteInitResult {
  journalMode: string;
  capacity: number;
  files: number;
}

class SqliteWorkerClient {
  private worker?: Worker;
  private nextId = 1;
  private readonly pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();

  request(message: DistributiveOmit<SqliteRequest, "id">): Promise<unknown> {
    const worker = this.worker ??= this.start();
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      worker.postMessage({ ...message, id } as SqliteRequest);
    });
  }

  get started() {
    return !!this.worker;
  }

  /** Ends the worker; pending requests reject. Only after `shutdown`, or when the worker is unusable. */
  terminate(reason = "SQLite worker stopped") {
    this.worker?.terminate();
    this.worker = undefined;
    this.fail(new Error(reason));
  }

  private fail(error: Error) {
    for (const waiter of this.pending.values()) waiter.reject(error);
    this.pending.clear();
  }

  private start(): Worker {
    const worker = new Worker(new URL("./worker.ts", import.meta.url), { type: "module", name: "accordion-sqlite" });
    worker.onmessage = (event: MessageEvent<SqliteResponse>) => {
      const response = event.data;
      const waiter = this.pending.get(response.id);
      if (!waiter) return;
      this.pending.delete(response.id);
      if (response.ok) waiter.resolve(response.result);
      else waiter.reject(Object.assign(new Error(response.error), { resultCode: response.code }));
    };
    worker.onerror = (event) => this.fail(new Error(`SQLite worker failed: ${event.message}`));
    return worker;
  }
}

let shared: SqliteWorkerClient | undefined;
export const sqliteWorker = () => shared ??= new SqliteWorkerClient();

/** Installs the VFS and proves a write and read back; rejects when OPFS or the pool is unavailable. */
export async function initSqlite(): Promise<SqliteInitResult> {
  return await sqliteWorker().request({ type: "init" }) as SqliteInitResult;
}

/** Closes every connection (checkpointing WAL), releases the access handles and stops the worker. */
export async function shutdownSqlite(timeoutMs = 5000): Promise<void> {
  const worker = shared;
  if (!worker?.started) return;
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("SQLite shutdown timed out")), timeoutMs);
      worker.request({ type: "shutdown" }).then(() => resolve(), reject).finally(() => clearTimeout(timer));
    });
  } finally {
    // Termination without a clean shutdown is crash-equivalent, which the WAL recovers from on the next open.
    worker.terminate("SQLite storage was shut down");
  }
}

/** Account-scoped folder: erasure deletes everything below it. */
export const accountPrefix = (accountPubkey: string) => `/envelopes/${encodeURIComponent(accountPubkey)}/`;
export const envelopeFileName = (accountPubkey: string, communityId: string) =>
  `${accountPrefix(accountPubkey)}${encodeURIComponent(communityId)}.sqlite3`;
export function communityFromFileName(accountPubkey: string, name: string): string | undefined {
  const prefix = accountPrefix(accountPubkey);
  if (!name.startsWith(prefix) || !name.endsWith(".sqlite3")) return undefined;
  try { return decodeURIComponent(name.slice(prefix.length, -".sqlite3".length)); } catch { return undefined; }
}

export const listSqliteFiles = async (prefix: string) =>
  await sqliteWorker().request({ type: "list", prefix }) as SqliteFileEntry[];
export const unlinkSqliteFiles = async (prefix: string, names?: string[]) =>
  await sqliteWorker().request({ type: "unlink", prefix, names }) as { removed: string[]; busy: string[] };

/**
 * A worker-hosted connection to one account/community file. The worker shares one physical connection per file
 * between handles; each `execute` is one postMessage round trip, processed in order.
 */
export async function openSqliteEnvelopeConnection(name: string, pragmas?: string) {
  const worker = sqliteWorker();
  const handle = await worker.request({ type: "open", name, pragmas }) as number;
  let closed = false;
  return {
    execute: (sql: string, params: SqliteValue[] = []) => closed
      ? Promise.reject(new Error("SQLite connection is closed"))
      : worker.request({ type: "exec", db: handle, sql, params }) as Promise<Record<string, unknown>[]>,
    close: async () => {
      if (closed) return;
      closed = true;
      await worker.request({ type: "close", db: handle });
    },
  };
}

/** Factory with the IndexedDB factory's ownership semantics: closing the SDK adapter closes its connection. */
export function createSqliteEnvelopeDatabaseFactory(pragmas?: string): Envelopes.ConcordEnvelopeDatabaseFactory {
  return (accountPubkey, communityId) => {
    let connection: ReturnType<typeof openSqliteEnvelopeConnection> | undefined;
    const open = () => connection ??= openSqliteEnvelopeConnection(envelopeFileName(accountPubkey, communityId), pragmas);
    return new class extends Envelopes.SqliteEnvelopeDatabase {
      private closing?: Promise<void>;
      override close(): Promise<void> {
        // The SDK adapter does not close its driver; release our handle once its transactions drained.
        return this.closing ??= super.close().then(async () => {
          await (await connection?.catch(() => undefined))?.close();
        });
      }
    }(open, { accountPubkey, communityId });
  };
}
