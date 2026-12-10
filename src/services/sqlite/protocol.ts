/** Messages between the main thread and the SQLite worker. */
export type SqliteValue = string | number | bigint | Uint8Array | null;

export type SqliteRequest =
  /** Install the VFS and prove a write/read round trip; resolves with the journal mode in use. */
  | { id: number; type: "init" }
  | { id: number; type: "open"; name: string; pragmas?: string }
  | { id: number; type: "exec"; db: number; sql: string; params: SqliteValue[] }
  | { id: number; type: "close"; db: number }
  /** Delete stored files under `prefix` (optionally only `names`); open files are skipped and reported as busy. */
  | { id: number; type: "unlink"; prefix: string; names?: string[] }
  /** Stored file names under `prefix`, with whether this session ever opened them. */
  | { id: number; type: "list"; prefix: string }
  /** Close every connection and release the pool's access handles before the worker is terminated. */
  | { id: number; type: "shutdown" }
  | { id: number; type: "info" }
  | { id: number; type: "probe" };

export interface SqliteFileEntry {
  name: string;
  open: boolean;
  touched: boolean;
}

export type SqliteResponse =
  | { id: number; ok: true; result: unknown }
  | { id: number; ok: false; error: string; code?: number };
