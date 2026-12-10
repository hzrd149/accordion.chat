/**
 * Chooses Concord's envelope history backend once per page session: SQLite (OPFS) by default, IndexedDB when OPFS is
 * unavailable (private browsing, old browsers, install failure) or when forced by the developer override.
 */
import { BehaviorSubject } from "rxjs";
import { initSqlite, sqliteWorker } from "./sqlite/envelopes";

export type EnvelopeBackend = "sqlite" | "indexeddb";
export interface EnvelopeBackendChoice {
  backend: EnvelopeBackend;
  /** Why IndexedDB was chosen; absent for SQLite. */
  reason?: "override" | "unsupported" | "failed";
  error?: string;
}

const OVERRIDE_KEY = "accordion:envelope-backend";

/** The developer override persisted in this browser; only "indexeddb" is meaningful. */
export function readEnvelopeBackendOverride(storage: Pick<Storage, "getItem"> | undefined = globalThis.localStorage) {
  if (import.meta.env.VITE_ACCORDION_ENVELOPES === "indexeddb") return "indexeddb" as const;
  try { return storage?.getItem(OVERRIDE_KEY) === "indexeddb" ? "indexeddb" as const : undefined; }
  catch { return undefined; }
}

export const envelopeBackendOverride$ = new BehaviorSubject<boolean>(readEnvelopeBackendOverride() === "indexeddb");

/** Takes effect on the next page load: the session keeps the backend it started with. */
export function setEnvelopeBackendOverride(forceIndexedDB: boolean) {
  try {
    if (forceIndexedDB) localStorage.setItem(OVERRIDE_KEY, "indexeddb");
    else localStorage.removeItem(OVERRIDE_KEY);
  } catch { /* The override is a developer convenience. */ }
  envelopeBackendOverride$.next(forceIndexedDB);
}

export interface ChooseOptions {
  override?: EnvelopeBackend;
  /** OPFS sync access handles exist only in dedicated workers; checking for OPFS itself is the cheap pre-check. */
  supported: boolean;
  /** Installs the pool and proves a round trip. */
  probe: () => Promise<unknown>;
  /** Releases a failed probe's worker. */
  abandon?: () => void;
  timeoutMs?: number;
}

export async function chooseEnvelopeBackend(options: ChooseOptions): Promise<EnvelopeBackendChoice> {
  if (options.override === "indexeddb") return { backend: "indexeddb", reason: "override" };
  if (!options.supported) return { backend: "indexeddb", reason: "unsupported" };
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("SQLite startup timed out")), options.timeoutMs ?? 10_000);
      options.probe().then(() => resolve(), reject).finally(() => clearTimeout(timer));
    });
    return { backend: "sqlite" };
  } catch (error) {
    options.abandon?.();
    return { backend: "indexeddb", reason: "failed", error: error instanceof Error ? error.message : String(error) };
  }
}

export const envelopeBackend$ = new BehaviorSubject<EnvelopeBackendChoice | undefined>(undefined);
let selection: Promise<EnvelopeBackendChoice> | undefined;

/** Memoized for the session; the SQLite worker starts only when it may be used. */
export function selectEnvelopeBackend(): Promise<EnvelopeBackendChoice> {
  return selection ??= (async () => {
    const override = readEnvelopeBackendOverride();
    const supported = typeof Worker === "function" && typeof navigator !== "undefined" &&
      typeof navigator.storage?.getDirectory === "function";
    const choice = await chooseEnvelopeBackend({
      override, supported, probe: initSqlite,
      abandon: () => sqliteWorker().terminate("SQLite is unavailable"),
    });
    if (choice.reason === "failed") console.warn("SQLite storage unavailable; using IndexedDB for message history", choice.error);
    envelopeBackend$.next(choice);
    return choice;
  })();
}
