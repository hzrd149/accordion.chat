// A read-only look at a community before joining it (CORD-05 §1: nothing joins or
// announces presence until the user accepts). The invite bundle carries the read
// keys, so a standalone in-memory engine can sync the community without a Join or
// a Community List entry. Joining goes through the client, which authenticates the
// root, records membership and publishes the Join; the preview is then discarded.
//
// Several previews may be open at once, keyed by community id, held in memory
// only: their material is never persisted. A pinned preview (services/preview-pins.ts)
// persists only its device-encrypted invite link and reopens by resolving it again.
import { BehaviorSubject } from "rxjs";
import type { Subscription } from "rxjs";
import { ConcordCommunity, logger } from "@applesauce/concord";
import type { ConcordClient, InviteBundle } from "@applesauce/concord";
import { eventStore, pool } from "../nostr";
import { previewMaterial } from "../helpers/preview-material";
import { createMediaTransport } from "./concord-media";

export interface CommunityPreview {
  bundle: InviteBundle;
  /** The invite link the bundle came from, when known; pinning needs it. */
  link?: string;
  community: ConcordCommunity;
  /** The client whose account is previewing; a different account never sees it. */
  client: ConcordClient;
  error?: string;
}

/** Open previews by community id, in the order they were opened. */
const state = new BehaviorSubject<ReadonlyMap<string, CommunityPreview>>(new Map());
export const communityPreviews$ = state.asObservable();
/** Per-preview watchers that drop a preview once its community is joined elsewhere. */
const watchers = new Map<string, Subscription>();

function update(change: (previews: Map<string, CommunityPreview>) => void) {
  const next = new Map(state.value);
  change(next);
  state.next(next);
}

/** The open preview of `cid`, when there is one. */
export function getPreview(cid: string | undefined): CommunityPreview | undefined {
  return cid ? state.value.get(cid) : undefined;
}

/**
 * Open a read-only preview of an invite bundle's community, alongside any others.
 * A community already joined or already previewed by this client keeps its engine;
 * its id is returned unchanged.
 */
export function openPreview(client: ConcordClient, bundle: InviteBundle, link?: string): string {
  const cid = bundle.community_id;
  if (client.getCommunity(cid)) return cid;
  const open = getPreview(cid);
  if (open?.client === client) {
    if (link && !open.link) update((previews) => previews.set(cid, { ...open, link }));
    return cid;
  }
  closePreview(cid);
  const community = new ConcordCommunity({
    material: previewMaterial(bundle),
    signer: client.signer,
    pubkey: client.pubkey,
    pool,
    eventStore,
    mediaTransport: createMediaTransport(),
    // Pin upkeep may publish; a preview never writes.
    pinUpkeep: false,
    historySync: "off",
    logger: logger.extend("accordion:preview"),
  });
  const preview: CommunityPreview = { bundle, link, community, client };
  update((previews) => previews.set(cid, preview));
  // Joined by another route (e.g. the Join modal): the joined engine takes over.
  watchers.set(cid, client.communities$.subscribe(() => {
    if (client.getCommunity(cid) && getPreview(cid)?.community === community) closePreview(cid);
  }));
  void community.start().catch((error: unknown) => {
    const current = getPreview(cid);
    if (current?.community !== community) return;
    update((previews) => previews.set(cid, { ...current, error: error instanceof Error ? error.message : String(error) }));
  });
  return cid;
}

/** Discard one preview engine and its in-memory history. */
export function closePreview(cid: string) {
  const preview = getPreview(cid);
  watchers.get(cid)?.unsubscribe();
  watchers.delete(cid);
  if (!preview) return;
  update((previews) => previews.delete(cid));
  try { preview.community.dispose(); }
  catch (error) { console.warn("Could not dispose community preview", error); }
}

/** Discard every preview. The Concord service calls this when it retires a client
 *  (sign-out, account switch, tab handover). */
export function closeAllPreviews() {
  for (const cid of [...state.value.keys()]) closePreview(cid);
}

/** Join a previewed community, then drop its preview in favor of the joined engine. */
export async function joinPreview(cid: string): Promise<string> {
  const preview = getPreview(cid);
  if (!preview) throw new Error("No community preview is open");
  const community = await preview.client.joinByBundle(preview.bundle);
  if (getPreview(cid)?.community === preview.community) closePreview(cid);
  return community.communityId;
}
