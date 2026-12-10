/** Messages between the main thread and the SQLite worker (spike). */
export type SqliteValue = string | number | Uint8Array | null;

export type SqliteRequest =
  | { id: number; type: "open"; name: string; pragmas?: string }
  | { id: number; type: "exec"; db: number; sql: string; params: SqliteValue[] }
  | { id: number; type: "close"; db: number }
  | { id: number; type: "info" }
  | { id: number; type: "probe" };

export type SqliteResponse =
  | { id: number; ok: true; result: unknown }
  | { id: number; ok: false; error: string; code?: number };
