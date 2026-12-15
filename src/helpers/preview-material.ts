import type { InviteBundle, JoinMaterial } from "@applesauce/concord";
import { STOCK_RELAYS, filterRelays } from "@applesauce/concord/helpers";

/**
 * Read-only material for previewing a community from its invite bundle, mirroring
 * the SDK's own bundle-to-material join step. The bundle's relays are untrusted,
 * so they pass the same filter a join applies.
 */
export function previewMaterial(bundle: InviteBundle): JoinMaterial {
  const relays = filterRelays(bundle.relays);
  return {
    community_id: bundle.community_id,
    owner: bundle.owner,
    owner_salt: bundle.owner_salt,
    community_root: bundle.community_root,
    ...(bundle.control_pk !== undefined ? { control_pk: bundle.control_pk } : {}),
    root_epoch: bundle.root_epoch,
    channels: [...(bundle.channels ?? [])],
    relays: relays.length ? relays : [...STOCK_RELAYS],
    name: bundle.name,
    held_roots: [...(bundle.held_roots ?? [])],
    ...(bundle.refounder !== undefined ? { refounder: bundle.refounder } : {}),
  };
}
