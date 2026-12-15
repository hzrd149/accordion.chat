// A read-only look at a community before joining it (CORD-05 §1: nothing joins or
// announces presence until the user accepts). The invite bundle carries the read
// keys, so a standalone in-memory engine can sync the community without a Join or
// a Community List entry. Joining goes through the client, which authenticates the
// root, records membership and publishes the Join; the preview is then discarded.
//
// One preview at a time, held in memory only: its material is never persisted.
import { BehaviorSubject } from "rxjs";
import { ConcordCommunity, logger } from "@applesauce/concord";
import type { ConcordClient, InviteBundle } from "@applesauce/concord";
import { eventStore, pool } from "../nostr";
import { previewMaterial } from "../helpers/preview-material";
import { createMediaTransport } from "./concord-media";

export interface CommunityPreview {
  bundle: InviteBundle;
  community: ConcordCommunity;
  /** The client whose account is previewing; a different account never sees it. */
  client: ConcordClient;
  error?: string;
}

const state = new BehaviorSubject<CommunityPreview | undefined>(undefined);
export const communityPreview$ = state.asObservable();

/** The active preview engine, when `cid` is the community being previewed. */
export function getPreview(cid: string | undefined): CommunityPreview | undefined {
  const preview = state.value;
  return cid && preview?.community.communityId === cid ? preview : undefined;
}

/**
 * Open a read-only preview of an invite bundle's community. A community already
 * joined needs no preview; its id is returned unchanged.
 */
export function openPreview(client: ConcordClient, bundle: InviteBundle): string {
  const cid = bundle.community_id;
  if (client.getCommunity(cid)) return cid;
  if (getPreview(cid)?.client === client) return cid;
  closePreview();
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
  const preview: CommunityPreview = { bundle, community, client };
  state.next(preview);
  void community.start().catch((error: unknown) => {
    if (state.value !== preview) return;
    state.next({ ...preview, error: error instanceof Error ? error.message : String(error) });
  });
  return cid;
}

/** Discard the preview engine and its in-memory history. The Concord service also
 *  calls this when it retires a client (sign-out, account switch, tab handover). */
export function closePreview() {
  const preview = state.value;
  if (!preview) return;
  state.next(undefined);
  try { preview.community.dispose(); }
  catch (error) { console.warn("Could not dispose community preview", error); }
}

/** Join the previewed community, then drop the preview in favor of the joined engine. */
export async function joinPreview(): Promise<string> {
  const preview = state.value;
  if (!preview) throw new Error("No community preview is open");
  const community = await preview.client.joinByBundle(preview.bundle);
  if (state.value === preview) closePreview();
  return community.communityId;
}
