import { ConcordClient, Drafts, Media, logger } from "@applesauce/concord";
import type { ConcordCommunity } from "@applesauce/concord";
import { BehaviorSubject, distinctUntilChanged, map, Subscription } from "rxjs";
import { accounts, eventStore, pool } from "../nostr";
import { createConcordUploader } from "../helpers/concord-uploader";
import { createConcordDecryptionCache } from "../helpers/concord-decryption-cache";
import { attachVoiceGc } from "../voice/registry";
import { attachUserIndexGc } from "./user-search";
import { createConcordStorage } from "./concord-storage";
import { activeConcordAutomation } from "./concord-automation";
import { observeSigner } from "./signer-activity";
import { observeConcordSync } from "./concord-sync-activity";
import { registerAccountResource } from "./account-lifecycle";
import { attachMediaGc, createMediaTransport, retireLegacyImageCache } from "./concord-media";
import { createConcordEnvelopeFactory } from "./concord-envelopes";
import { selectEnvelopeBackend } from "./envelope-backend";
import type { EnvelopeBackend } from "./envelope-backend";
import { attachEnvelopeFileMaintenance, resumeSqliteErasures } from "./sqlite/maintenance";
import { closeAllPreviews } from "./community-preview";
import { attachPreviewPins } from "./preview-pins";

export interface ConcordState {
  client: ConcordClient | null;
  accountId?: string;
  status: "idle" | "starting" | "ready" | "error";
  error?: string;
  syncing: boolean;
  syncError?: string;
}

const emptyState = (): ConcordState => ({
  client: null, status: "idle", syncing: false,
});
const state = new BehaviorSubject<ConcordState>(emptyState());
export const concordState$ = state.asObservable();
export const concordClient$ = concordState$.pipe(map((value) => value.client), distinctUntilChanged());
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

interface Session {
  client: ConcordClient;
  retired: boolean;
  starting: boolean;
  timer?: ReturnType<typeof setTimeout>;
  retire: () => void;
  close: () => Promise<void>;
}
let session: Session | undefined;
let subscription: Subscription | undefined;

function update(owner: Session, patch: Partial<ConcordState>) {
  if (session === owner && !owner.retired) state.next({ ...state.value, ...patch });
}

function startSession(owner: Session) {
  if (owner.retired || owner.starting) return;
  owner.starting = true;
  update(owner, { status: "starting", error: undefined });
  // Extension signers may be injected shortly after application startup.
  owner.timer = setTimeout(() => {
    owner.timer = undefined;
    if (owner.retired) return;
    void owner.client.start().then(() => {
      update(owner, { status: "ready" });
    }).catch((error: unknown) => {
      if (!owner.retired) {
        owner.client.stop();
        update(owner, { status: "error", error: message(error) });
      }
    }).finally(() => { owner.starting = false; });
  }, 100);
}

/** Resolves once the retired session's community writes settled and its storage closed. */
function retireSession(): Promise<void> {
  const owner = session;
  session = undefined;
  // A community preview reads through this client's signer; it never outlives it.
  closeAllPreviews();
  state.next(emptyState());
  if (!owner) return Promise.resolve();
  try { owner.retire(); }
  catch (error) { console.warn("Could not dispose community client", error); }
  const closed = owner.close();
  closed.catch((error: unknown) => console.warn("Could not close community storage", error));
  return closed;
}

function openSession(account: NonNullable<typeof accounts.active>, backend: EnvelopeBackend) {
  const stores: Array<{ close(): Promise<unknown> }> = [];
  const detach = new Subscription();
  let client: ConcordClient | undefined;
  let owner: Session | undefined;
  let close: (() => Promise<void>) | undefined;
  let drainingCommunities: ConcordCommunity[] = [];
  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    if (owner) {
      owner.retired = true;
      clearTimeout(owner.timer);
    }
    // stop/dispose clears the client's community map. Capture handles first so
    // admitted background writes can settle before external adapters are closed.
    drainingCommunities = client?.communities$.value.flatMap(({ material }) =>
      client?.getCommunity(material.community_id) ?? []) ?? [];
    try { detach.unsubscribe(); }
    finally {
      client?.dispose();
    }
  };
  const closeStores = async () => {
    // Re-evaluate on every close attempt: an earlier bounded drain may have timed out.
    await Promise.all(drainingCommunities.map(async (community) => {
      const result = await community.drain();
      if (result.status !== "settled") throw new Error("Community writes have not settled; storage must remain open");
    }));
    const results = await Promise.allSettled(stores.map((store) => Promise.resolve().then(() => store.close())));
    const failures = results.filter((result) => result.status === "rejected");
    if (failures.length) throw new AggregateError(failures.map((result) => result.reason), "Could not close community storage");
  };
  try {
    // Register before construction so even partial setup participates in logout.
    close = registerAccountResource(account.pubkey, async () => {
      try { dispose(); } finally { await closeStores(); }
    });
    const envelopes = createConcordEnvelopeFactory(backend);
    detach.add(() => envelopes.dispose());
    const drafts = Drafts.createIndexedDBDraftStore();
    stores.push(drafts);
    const storage = createConcordStorage(account.pubkey);
    stores.push(storage);
    const mediaFactory = Media.createIndexedDBMediaStoreFactory(account.pubkey);
    stores.push(mediaFactory);
    client = new ConcordClient({
      signer: observeSigner(account, account.pubkey), pool, eventStore,
      uploader: createConcordUploader(account),
      envelopeDatabaseFactory: envelopes.factory, draftStore: drafts, storage,
      // Every Concord signer decryption (lists, rekeys, channel keys) is reused from device-encrypted storage.
      decryptionCache: createConcordDecryptionCache(storage, "lists"),
      giftWrapReceiverOptions: { decryptionCache: createConcordDecryptionCache(storage, "gift-wrap") },
      mediaFactory, mediaTransport: createMediaTransport(),
      ...activeConcordAutomation, logger: logger.extend("accordion"),
    });
    owner = { client, retired: false, starting: false, retire: dispose, close };
    session = owner;
    state.next({ ...emptyState(), client, accountId: account.id, status: "starting" });
    const current = owner;
    // A completed list publication also recovers a failed manual list write.
    detach.add(client.communityListDirty$.pipe(distinctUntilChanged()).subscribe((dirty) => {
      if (!dirty) update(current, { syncError: undefined });
    }));
    // Pinned previews keep their invite links in this account's device-encrypted storage.
    detach.add(attachPreviewPins(client, storage));
    detach.add(attachVoiceGc(client));
    detach.add(attachUserIndexGc(client));
    detach.add(observeConcordSync(client));
    detach.add(client.schedulePurge());
    detach.add(attachMediaGc(client, account.pubkey));
    if (backend === "sqlite") detach.add(attachEnvelopeFileMaintenance(client, account.pubkey));
    startSession(owner);
  } catch (error) {
    session = undefined;
    try { dispose(); }
    catch (disposeError) { console.warn("Could not dispose community client", disposeError); }
    finally { void (close ? close() : closeStores()).catch(console.warn); }
    state.next({ ...emptyState(), status: "error", error: message(error) });
  }
}

/** Application-owned account lifecycle; React subscriptions never start clients. */
export function startConcord() {
  if (subscription) return;
  void retireLegacyImageCache().catch((error: unknown) => console.warn("Could not retire legacy image cache", error));
  const started = new Subscription();
  subscription = started;
  // The envelope backend is chosen once, before any community storage opens.
  void selectEnvelopeBackend().then(async (choice) => {
    if (choice.backend === "sqlite") {
      await resumeSqliteErasures().catch((error: unknown) => console.warn("Could not finish SQLite erasure", error));
    }
    if (started.closed) return;
    backend = choice.backend;
    started.add(accounts.active$.pipe(distinctUntilChanged()).subscribe((account) => {
      void retireSession();
      if (account) openSession(account, choice.backend);
    }));
  });
}

/** Resolves once the active session's writes settled and its storage closed. */
export function stopConcord(): Promise<void> {
  subscription?.unsubscribe();
  subscription = undefined;
  return retireSession();
}

let backend: EnvelopeBackend | undefined;

export function retryConcord() {
  if (session) startSession(session);
  else if (subscription && backend && accounts.active) openSession(accounts.active, backend);
}

export async function syncCommunityKeys() {
  const owner = session;
  if (!owner || owner.retired || state.value.syncing) return;
  update(owner, { syncing: true, syncError: undefined });
  try { await owner.client.saveCommunityList(); }
  catch (error) { update(owner, { syncError: message(error) }); }
  finally { update(owner, { syncing: false }); }
}

if (import.meta.hot) import.meta.hot.dispose(stopConcord);
