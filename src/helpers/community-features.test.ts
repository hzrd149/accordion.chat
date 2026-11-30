import { describe, expect, it } from "vitest";
import type { CommunityState, JoinMaterial } from "@applesauce/concord";
import { communityFeatures } from "./community-features";

const material = { community_id: "c", owner: "o", root_epoch: 0, relays: [], channels: [] } as unknown as JoinMaterial;
const base = {
  material, channels: [{ channel_id: "a", name: "a", private: true }], roles: [], grants: new Map(), banlist: new Set(),
  inviteLinks: new Set(), members: new Set(), dissolved: false,
} as unknown as CommunityState;
const byId = (features: ReturnType<typeof communityFeatures>) => Object.fromEntries(features.map((f) => [f.id, f]));

describe("communityFeatures", () => {
  it("reports legacy revisions before the split and Roles v2", () => {
    const f = byId(communityFeatures(material, base, 100));
    expect(f.control.tone).toBe("legacy");
    expect(f.roster.mode).toBe("legacy Roster (vsk 1)");
    expect(f.categories.tone).toBe("unavailable");
    expect(f["channel-metadata"].mode).toBe("plain");
    expect(f.expiration.mode).toBe("off");
  });

  it("reports current revisions and usage on Roles v2", () => {
    const state = {
      ...base,
      everyone: { permissions: "0", legacy: ["a"] },
      categories: [{ id: "x", deleted: false }, { id: "y", deleted: true }],
      channelOverwrites: new Map([["a", [{}, {}]]]),
      suspendedChannelPolicy: new Set(["a"]),
      timeouts: new Map([["m", { from: 50, until: 150 }], ["n", { from: 0, until: 10 }]]),
      metadata: { name: "c", message_expiration: 86_400 * 7 },
    } as unknown as CommunityState;
    const f = byId(communityFeatures({ ...material, control_pk: "p" }, state, 100));
    expect(f.control.tone).toBe("current");
    expect(f.roster.details).toContain("1 channel on the legacy list");
    expect(f.categories.details).toEqual(["1 category"]);
    expect(f["channel-permissions"].tone).toBe("warning");
    expect(f.tenure.details).toEqual(["1 active"]);
    expect(f.expiration.mode).toBe("after 7 days");
  });

  it("shows only the control plane before the Control fold", () => {
    expect(communityFeatures(material, undefined, 0).map((f) => f.id)).toEqual(["control"]);
  });
});
