// Pinned community previews: an account remembers previews across reloads so they can
// be reopened, syncing from the invite again. Only the invite link and display hints
// are stored, in the account's device-encrypted Concord storage; never the bundle,
// derived key material or synced content. The Concord service attaches one session
// per client (after the tab lock); its storage closes with the client's stores and is
// erased with the account's other `<pubkey>:value:*` records.
import { BehaviorSubject, Subscription, filter, take } from "rxjs";
import type { ConcordClient } from "@applesauce/concord";
import { PREVIEW_PINS_KEY, parsePreviewPins, serializePreviewPins } from "../helpers/preview-pins";
import type { PreviewPin } from "../helpers/preview-pins";
import { getPreview, openPreview } from "./community-preview";
import { resolveBundle } from "./invite-bundles";

export type { PreviewPin } from "../helpers/preview-pins";

/** Why a pinned preview is not open: still resolving its invite, or the invite failed. */
export type PinResolution = "loading" | "revoked" | "missing" | "invalid";

export interface PreviewPinsState {
  client: ConcordClient | null;
  pins: ReadonlyMap<string, PreviewPin>;
  resolution: ReadonlyMap<string, PinResolution>;
}

export interface PinStorage {
  getItem(key: string): Promise<string | null | undefined>;
  setItem(key: string, value: string): Promise<unknown>;
  removeItem(key: string): Promise<unknown>;
}

interface Session {
  client: ConcordClient;
  storage: PinStorage;
  active: boolean;
  /** Whether the stored pins were read; until then nothing may be written over them. */
  loaded: boolean;
  /** The read in progress, if any. */
  loading?: Promise<void>;
  lane: Promise<void>;
  resolving: Map<string, Subscription>;
}

const empty = (): PreviewPinsState => ({ client: null, pins: new Map(), resolution: new Map() });
const state = new BehaviorSubject<PreviewPinsState>(empty());
export const previewPins$ = state.asObservable();
let session: Session | undefined;

function update(owner: Session, change: (pins: Map<string, PreviewPin>, resolution: Map<string, PinResolution>) => void) {
  if (session !== owner) return;
  const pins = new Map(state.value.pins);
  const resolution = new Map(state.value.resolution);
  change(pins, resolution);
  state.next({ client: owner.client, pins, resolution });
}

function persist(owner: Session) {
  // Never write a snapshot that did not start from the stored pins.
  if (!owner.active || !owner.loaded) return owner.lane;
  const pins = [...state.value.pins.values()];
  owner.lane = owner.lane.then(() => {
    // The session may have closed (and its storage with it) while this write queued.
    if (!owner.active) return;
    return pins.length
      ? owner.storage.setItem(PREVIEW_PINS_KEY, serializePreviewPins(pins))
      : owner.storage.removeItem(PREVIEW_PINS_KEY);
  }).then(() => undefined, (error: unknown) => {
    console.warn("Could not save pinned previews", error);
  });
  return owner.lane;
}

function stopResolving(owner: Session, cid: string) {
  owner.resolving.get(cid)?.unsubscribe();
  owner.resolving.delete(cid);
}

/** Reads the stored pins, joining a read already in flight. */
function load(owner: Session): Promise<void> {
  if (owner.loaded) return Promise.resolve();
  if (owner.loading) return owner.loading;
  const attempt: Promise<void> = Promise.resolve()
    .then(() => owner.storage.getItem(PREVIEW_PINS_KEY))
    .then((stored) => {
      if (session !== owner) return;
      owner.loaded = true;
      update(owner, (pins) => {
        for (const pin of parsePreviewPins(stored)) if (!pins.has(pin.cid)) pins.set(pin.cid, pin);
      });
      dropJoined(owner);
    })
    .finally(() => {
      if (owner.loading === attempt) owner.loading = undefined;
    });
  owner.loading = attempt;
  return attempt;
}

/** Waits for the stored pins, reading again if the last read failed; rejects if they stay unreadable. */
async function ensureLoaded(owner: Session): Promise<void> {
  await owner.loading?.catch(() => undefined);
  if (!owner.loaded && session === owner) {
    await load(owner).catch((error: unknown) => console.warn("Could not load pinned previews", error));
  }
  if (!owner.loaded && session === owner) throw new Error("Pinned previews are unavailable");
}

/** A joined community needs no pin: drop it silently. */
function dropJoined(owner: Session) {
  if (!owner.loaded) return;
  const joined = [...state.value.pins.keys()].filter((cid) => owner.client.getCommunity(cid));
  if (!joined.length) return;
  for (const cid of joined) stopResolving(owner, cid);
  update(owner, (pins, resolution) => {
    for (const cid of joined) {
      pins.delete(cid);
      resolution.delete(cid);
    }
  });
  void persist(owner);
}

/** Loads this client's pins and keeps them for its lifetime; unsubscribing ends the session. */
export function attachPreviewPins(client: ConcordClient, storage: PinStorage): Subscription {
  for (const cid of session?.resolving.keys() ?? []) stopResolving(session!, cid);
  if (session) session.active = false;
  const owner: Session = {
    client, storage, active: true, loaded: false, lane: Promise.resolve(), resolving: new Map(),
  };
  session = owner;
  state.next({ ...empty(), client });
  // Never let a storage failure break the Concord session that attaches pins.
  const first = load(owner).catch((error: unknown) => console.warn("Could not load pinned previews", error));
  const subscription = new Subscription();
  void first.then(() => {
    if (session !== owner) return;
    subscription.add(client.communities$.subscribe(() => dropJoined(owner)));
  });
  subscription.add(() => {
    owner.active = false;
    for (const cid of [...owner.resolving.keys()]) stopResolving(owner, cid);
    if (session === owner) {
      session = undefined;
      state.next(empty());
    }
  });
  return subscription;
}

/** The current session's pin for `cid`, if any. */
export function getPreviewPin(cid: string | undefined): PreviewPin | undefined {
  return cid && session ? state.value.pins.get(cid) : undefined;
}

/** Remember an open preview (opened from an invite link) for this account. */
export async function pinPreview(cid: string): Promise<void> {
  const owner = session;
  if (!owner) throw new Error("No account is signed in");
  await ensureLoaded(owner);
  const preview = getPreview(cid);
  if (!preview || preview.client !== owner.client) throw new Error("No community preview is open");
  if (!preview.link) throw new Error("This preview has no invite link to pin");
  if (owner.client.getCommunity(cid) || session !== owner) return;
  const link = preview.link;
  update(owner, (pins) => pins.set(cid, { cid, link, name: preview.bundle.name, pinnedAt: pins.get(cid)?.pinnedAt ?? Date.now() }));
  await persist(owner);
}

/** Forget a pin. An open preview stays open until it is closed. */
export async function unpinPreview(cid: string): Promise<void> {
  const owner = session;
  if (!owner) return;
  await ensureLoaded(owner);
  if (session !== owner || !state.value.pins.has(cid)) return;
  stopResolving(owner, cid);
  update(owner, (pins, resolution) => {
    pins.delete(cid);
    resolution.delete(cid);
  });
  await persist(owner);
}

/**
 * Reopen a pinned preview by resolving its invite link again (never a cached bundle).
 * A failed resolution is kept until `retry` asks again.
 */
export function openPinnedPreview(cid: string, { retry = false }: { retry?: boolean } = {}) {
  const owner = session;
  const pin = getPreviewPin(cid);
  if (!owner || !pin || owner.client.getCommunity(cid) || getPreview(cid)?.client === owner.client) return;
  const current = state.value.resolution.get(cid);
  if (current === "loading" || (current && !retry)) return;
  update(owner, (_, resolution) => resolution.set(cid, "loading"));
  const fail = (status: PinResolution) => update(owner, (_, resolution) => resolution.set(cid, status));
  const subscription = resolveBundle(pin.link, { fresh: true }).pipe(
    filter((result) => result.status !== "loading"),
    take(1),
  ).subscribe({
    next: (result) => {
      owner.resolving.delete(cid);
      if (session !== owner || getPreviewPin(cid) !== pin) return;
      if (result.status !== "ready") return fail(result.status);
      if (result.bundle.community_id !== cid) return fail("invalid");
      update(owner, (_, resolution) => resolution.delete(cid));
      openPreview(owner.client, result.bundle, pin.link);
    },
    error: () => {
      owner.resolving.delete(cid);
      if (session === owner) fail("invalid");
    },
  });
  if (!subscription.closed) owner.resolving.set(cid, subscription);
}
