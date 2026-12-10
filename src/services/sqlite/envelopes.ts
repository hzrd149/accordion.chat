/**
 * Spike: Concord envelope history on SQLite WASM (`opfs-sahpool`) through the SDK's public SQLite seam.
 * Enable with `localStorage['accordion:sqlite'] = '1'` (or `VITE_ACCORDION_SQLITE=1`); IndexedDB stays the default.
 */
import { Envelopes } from "@applesauce/concord";
import type { SqliteRequest, SqliteResponse, SqliteValue } from "./protocol";

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

export function sqliteEnvelopesEnabled(): boolean {
  if (import.meta.env.VITE_ACCORDION_SQLITE === "1") return true;
  try {
    return globalThis.localStorage?.getItem("accordion:sqlite") === "1";
  } catch {
    return false;
  }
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
    worker.onerror = (event) => {
      const error = new Error(`SQLite worker failed: ${event.message}`);
      for (const waiter of this.pending.values()) waiter.reject(error);
      this.pending.clear();
    };
    return worker;
  }
}

let shared: SqliteWorkerClient | undefined;
export const sqliteWorker = () => shared ??= new SqliteWorkerClient();

async function fileName(accountPubkey: string, communityId: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([accountPubkey, communityId])));
  const hex = [...new Uint8Array(digest).slice(0, 16)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return `/envelopes-${hex}.sqlite3`;
}

/**
 * One worker-hosted connection per account/community file. Each `execute` is one postMessage round trip; the
 * worker processes a connection's statements in order, which is all the SDK's transaction lane needs.
 */
export async function openSqliteEnvelopeConnection(accountPubkey: string, communityId: string) {
  const worker = sqliteWorker();
  const handle = await worker.request({
    type: "open",
    name: await fileName(accountPubkey, communityId),
    // Benchmark hook only: `?pragmas=` on the bench page overrides the connection pragmas.
    pragmas: new URLSearchParams(globalThis.location?.search).get("pragmas") ?? undefined,
  }) as number;
  let closed = false;
  return {
    execute: (sql: string, params: SqliteValue[] = []) => closed
      ? Promise.reject(new Error("SQLite connection is closed"))
      : worker.request({ type: "exec", db: handle, sql, params }) as Promise<unknown[]>,
    close: async () => {
      if (closed) return;
      closed = true;
      await worker.request({ type: "close", db: handle });
    },
  };
}

/** Factory with the IndexedDB factory's ownership semantics: closing the SDK adapter closes its connection. */
export function createSqliteEnvelopeDatabaseFactory(): Envelopes.ConcordEnvelopeDatabaseFactory {
  return (accountPubkey, communityId) => {
    let connection: ReturnType<typeof openSqliteEnvelopeConnection> | undefined;
    const open = () => connection ??= openSqliteEnvelopeConnection(accountPubkey, communityId);
    return new class extends Envelopes.SqliteEnvelopeDatabase {
      private closing?: Promise<void>;
      override close(): Promise<void> {
        return this.closing ??= super.close().then(async () => {
          await (await connection?.catch(() => undefined))?.close();
        });
      }
    }(open, { accountPubkey, communityId });
  };
}
