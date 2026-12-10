/**
 * SQLite envelope file lifecycle: delete files for communities the account no longer belongs to, erase an account's
 * files on sign-out, and retire the account's legacy IndexedDB envelope databases once SQLite is confirmed working.
 */
import type { ConcordClient } from "@applesauce/concord";
import { combineLatest, debounceTime, exhaustMap, filter, from } from "rxjs";
import type { Observable } from "rxjs";
import { selectEnvelopeBackend } from "../envelope-backend";
import {
  accountPrefix, communityFromFileName, createSqliteEnvelopeDatabaseFactory, initSqlite, listSqliteFiles, unlinkSqliteFiles,
} from "./envelopes";

const PENDING_ERASE_KEY = "accordion:sqlite-erase";

function pendingErasures(): string[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(PENDING_ERASE_KEY) ?? "[]");
    return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
  } catch { return []; }
}

function setPendingErasures(pubkeys: string[]) {
  if (pubkeys.length) localStorage.setItem(PENDING_ERASE_KEY, JSON.stringify([...new Set(pubkeys)]));
  else localStorage.removeItem(PENDING_ERASE_KEY);
}

/**
 * Deletes every SQLite envelope file of `pubkey`. Recorded first, so an erasure the pool could not perform now (pool
 * unavailable this session) completes at the next SQLite start, before any client opens storage.
 */
export async function eraseSqliteEnvelopes(pubkey: string): Promise<void> {
  setPendingErasures([...pendingErasures(), pubkey]);
  const choice = await selectEnvelopeBackend();
  // No OPFS means no files were ever written in this browser profile.
  if (choice.reason === "unsupported") return void setPendingErasures(pendingErasures().filter((entry) => entry !== pubkey));
  // The developer override still lets the pool open to delete files; a failed pool keeps the erasure pending.
  if (choice.backend !== "sqlite") {
    if (choice.reason !== "override") return;
    await initSqlite();
  }
  await eraseAccountFiles(pubkey);
}

async function eraseAccountFiles(pubkey: string) {
  const { busy } = await unlinkSqliteFiles(accountPrefix(pubkey));
  // Erasure runs after the account's storage closed; an open file means a writer is still active.
  if (busy.length) throw new Error(`${busy.length} SQLite history file(s) are still open`);
  setPendingErasures(pendingErasures().filter((entry) => entry !== pubkey));
}

/** Completes erasures recorded while the pool was unavailable. Call before the Concord client starts. */
export async function resumeSqliteErasures(): Promise<void> {
  for (const pubkey of pendingErasures()) await eraseAccountFiles(pubkey);
}

/**
 * Envelope history is re-fetchable and SDK sync checkpoints live in the same database, so a fresh SQLite file
 * resyncs from relays. Delete the account's IndexedDB copies only after SQLite restored the account.
 */
export async function retireLegacyEnvelopeDatabases(pubkey: string, factory: IDBFactory = globalThis.indexedDB) {
  if (typeof factory?.databases !== "function") return;
  const prefix = "concord:envelopes:v1:";
  const names = (await factory.databases()).flatMap(({ name }) => {
    if (!name?.startsWith(prefix)) return [];
    try {
      const tuple: unknown = JSON.parse(name.slice(prefix.length));
      return Array.isArray(tuple) && tuple[0] === pubkey ? [name] : [];
    } catch { return []; }
  });
  await Promise.all(names.map((name) => new Promise<void>((resolve, reject) => {
    const request = factory.deleteDatabase(name);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
    // Another connection would block; the tab lock means there is none, so do not wait forever.
    request.onblocked = () => reject(new Error(`Deleting ${name} is blocked`));
  })));
}

export interface OrphanInput {
  files: { name: string; open: boolean; touched: boolean }[];
  members: ReadonlySet<string>;
  cleaning: ReadonlySet<string>;
  account: string;
}

/**
 * Files safe to delete without opening them: not open, not a membership, no pending SDK cleanup, and never opened
 * in this session (left in an earlier session, possibly under the IndexedDB fallback). Files touched this session are
 * returned as `check`: delete only once the SDK finished erasing them, so a cleanup in progress never loses its
 * generation fence.
 */
export function classifyEnvelopeFiles({ files, members, cleaning, account }: OrphanInput) {
  const stale: string[] = [];
  const check: { name: string; communityId: string }[] = [];
  for (const file of files) {
    const communityId = communityFromFileName(account, file.name);
    if (!communityId || file.open || members.has(communityId) || cleaning.has(communityId)) continue;
    if (file.touched) check.push({ name: file.name, communityId });
    else stale.push(file.name);
  }
  return { stale, check };
}

type Memberships = ConcordClient["communities$"]["value"];
type CleanupStatus = ConcordClient["cleanupStatus$"] extends Observable<infer T> ? T : never;

async function collect(account: string, memberships: Memberships, status: CleanupStatus) {
  if (!status.journalReady) return;
  const members = new Set(memberships.map(({ material }) => material.community_id));
  const cleaning = new Set(status.operations.map((operation) => operation.communityId));
  const { stale, check } = classifyEnvelopeFiles({ files: await listSqliteFiles(accountPrefix(account)), members, cleaning, account });
  const erased: string[] = [];
  const factory = createSqliteEnvelopeDatabaseFactory();
  for (const { name, communityId } of check) {
    const database = factory(account, communityId);
    try {
      const state = await database.communityState();
      if (state.state === "erased" || (state.state === "open" && state.vacant)) erased.push(name);
    } finally { await database.close(); }
  }
  const names = [...stale, ...erased];
  // The worker skips any file an SDK adapter reopened meanwhile.
  if (names.length) await unlinkSqliteFiles(accountPrefix(account), names);
}

/** Runs once the client restored memberships, and again whenever memberships or SDK cleanups change. */
export function attachEnvelopeFileMaintenance(client: ConcordClient, account: string) {
  let migrated = false;
  const subscription = combineLatest([client.restored$, client.communities$, client.cleanupStatus$]).pipe(
    filter(([restored]) => restored),
    debounceTime(3000),
    exhaustMap(([, memberships, status]) => from((async () => {
      if (!migrated) {
        migrated = true;
        await retireLegacyEnvelopeDatabases(account).catch((error: unknown) => {
          migrated = false;
          console.warn("Could not delete legacy IndexedDB message history", error);
        });
      }
      await collect(account, memberships, status);
    })().catch((error: unknown) => console.warn("Could not clean up SQLite message history", error)))),
  ).subscribe();
  return () => subscription.unsubscribe();
}
