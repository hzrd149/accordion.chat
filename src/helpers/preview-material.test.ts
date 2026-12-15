import { describe, expect, it } from "vitest";
import type { InviteBundle } from "@applesauce/concord";
import { STOCK_RELAYS } from "@applesauce/concord/helpers";
import { previewMaterial } from "./preview-material";

const bundle = {
  community_id: "c", owner: "o", owner_salt: "s", community_root: "r", control_pk: "p", root_epoch: 2,
  channels: [{ id: "x", key: "k", epoch: 1, name: "secret" }], relays: ["wss://relay.example.com", "ws://localhost:7777"],
  name: "Club", icon: { url: "u" }, description: "d", expires_at: 1, creator_npub: "n", label: "l",
} as unknown as InviteBundle;

describe("previewMaterial", () => {
  it("keeps the bundle's material and drops its presentation fields", () => {
    const material = previewMaterial(bundle);
    expect(material).toEqual({
      community_id: "c", owner: "o", owner_salt: "s", community_root: "r", control_pk: "p", root_epoch: 2,
      channels: bundle.channels, relays: ["wss://relay.example.com"], name: "Club", held_roots: [],
    });
    expect(material.channels).not.toBe(bundle.channels);
  });

  it("falls back to stock relays when the bundle's relays are all refused", () => {
    expect(previewMaterial({ ...bundle, relays: ["ws://127.0.0.1"] }).relays).toEqual(STOCK_RELAYS);
  });
});
