import { describe, expect, it, vi } from "vitest";
import type { ConcordClient, CommunityListCommunity, JoinMaterial } from "@applesauce/concord";
import type { NostrEvent } from "applesauce-core/helpers";
import { inspectCommunityList, serializeCommunityListInspection } from "../src/helpers/community-list-debug";

const PUBLIC = "01".repeat(32);
const ROOT = "ab".repeat(32);
const STAFF = "cd".repeat(32);
const CHANNEL = "ef".repeat(32);
const HISTORY = "bc".repeat(32);
const TOKEN = "not-a-hex-secret-token";
const material: JoinMaterial = {
  community_id: PUBLIC, owner: PUBLIC, owner_salt: PUBLIC,
  community_root: ROOT, control_root: STAFF, control_pk: PUBLIC,
  root_epoch: 2, name: "Test community", relays: ["wss://relay.example"],
  channels: [{ id: PUBLIC, key: CHANNEL, epoch: 1, name: "Private" }],
  held_roots: [{ epoch: 1, key: HISTORY }],
};
const entry: CommunityListCommunity = {
  community_id: PUBLIC, seed: { ...material, root_epoch: 0 }, current: material, added_at: 1700000000000,
};
const event = (index: number, id = PUBLIC): NostrEvent => ({
  id, pubkey: PUBLIC, kind: 33302, created_at: 1700000000, tags: [["d", String(index)]],
  content: "encrypted-ciphertext", sig: "00".repeat(64),
});

function fixture(options: { knowledge?: "unknown" | "complete"; count?: number; remote?: boolean; dormant?: boolean } = {}) {
  const membership = structuredClone(entry);
  const document = {
    entries: options.remote === false ? [] : [membership],
    tombstones: [{ community_id: PUBLIC, removed_at: 1690000000000 }],
    custom_list_extension: { opaqueCredential: TOKEN },
  };
  const versions = new Map([
    [0, { index: 0, id: PUBLIC, created_at: 1700000000, document: { ...document, frags: options.count ?? 1 } }],
  ]);
  if (options.dormant) versions.set(3, {
    index: 3, id: "02".repeat(32), created_at: 1690000000, document: { ...document, frags: 4 },
  });
  const fragments = {
    indexes: [...versions.keys()], count: options.count ?? 1, complete: (options.count ?? 1) === 1,
    get: (index: number) => versions.get(index),
    document, documentAll: document,
    indexesFor: () => [0],
    duplicateResidue: [] as string[], dormantResidue: options.dormant ? [3] : [], residue: !!options.dormant,
    strandedExtensionKeys: () => ["custom_list_extension"],
  };
  const mutations = { save: vi.fn(), unlock: vi.fn() };
  const client = {
    memberships: () => ({
      entries: [membership], tombstones: document.tombstones, knowledge: options.knowledge ?? "complete",
      locked: options.remote === false, pending: true,
    }),
    phase$: { value: "ready" }, communityListDirty$: { value: true },
    communityListSync: { fragments, unreceived: [] },
    getCommunity: () => undefined,
    saveCommunityList: mutations.save, unlockCommunityListFragments: mutations.unlock,
  } as unknown as ConcordClient;
  const snapshot = inspectCommunityList(client, PUBLIC, [event(0)], {
    knowledge: options.knowledge ?? "complete", pending: true,
    persistence: { pending: true, error: new Error(`arbitrary exception with ${ROOT} and ${TOKEN}`) },
  }, new Date("2026-11-28T12:00:00Z"));
  return { snapshot, client, mutations };
}

describe("Community List inspection", () => {
  it("captures live memberships, raw fragment evidence and distinct status without any mutation", () => {
    const { snapshot, mutations } = fixture();
    expect(snapshot.captured_at).toBe("2026-11-28T12:00:00.000Z");
    expect(snapshot.loaded_memberships.entries[0].current.community_root).toBe(ROOT);
    expect(snapshot.list_status.persistence?.pending).toBe(true);
    expect(snapshot.summary.pending).toBe(true);
    expect(snapshot.client.unpublished_changes).toBe(true);
    expect(snapshot.cached_fragment_events[0].matches_decrypted_version).toBe(true);
    expect(snapshot.membership_summary[0].comparison).toContain("matches");
    expect(snapshot.membership_summary[0].engine_phase).toBe("not constructed");
    expect(mutations.save).not.toHaveBeenCalled();
    expect(mutations.unlock).not.toHaveBeenCalled();
  });

  it("does not label absent fragment membership as absent from relays when knowledge is incomplete", () => {
    const { snapshot } = fixture({ remote: false, knowledge: "unknown" });
    expect(snapshot.membership_summary[0].comparison).toContain("relay knowledge incomplete");
    expect(snapshot.summary.locked).toBe(true);
    expect(snapshot.summary.live_memberships).toBe(1);
  });

  it("keeps dormant state and bounds missing-index previews for huge declarations", () => {
    const { snapshot } = fixture({ count: Number.MAX_SAFE_INTEGER, dormant: true });
    expect(snapshot.summary.missing_decrypted_indexes_preview).toHaveLength(32);
    expect(snapshot.summary.missing_decrypted_count).toBe(Number.MAX_SAFE_INTEGER - 2);
    const dormant = fixture({ dormant: true }).snapshot;
    expect(dormant.decrypted_fragments[1].dormant).toBe(true);
    expect(dormant.summary.dormant_residue).toEqual([3]);
  });

  it("excludes other accounts and unrelated kinds from cached list evidence", () => {
    const { client } = fixture();
    const inspection = inspectCommunityList(client, PUBLIC, [
      event(0), { ...event(1), pubkey: "03".repeat(32) }, { ...event(2), kind: 1 },
    ], { knowledge: "complete", pending: false });
    expect(inspection.cached_fragment_events).toHaveLength(1);
  });

  it("detects a newer cached ciphertext than the held decrypted version", () => {
    const { client } = fixture();
    const inspection = inspectCommunityList(client, PUBLIC, [event(0, "09".repeat(32))], { knowledge: "complete", pending: false });
    expect(inspection.cached_fragment_events[0].matches_decrypted_version).toBe(false);
  });
});

describe("Community List export privacy", () => {
  it("redacts all known keys, arbitrary wire extensions and exception contents by default", () => {
    const { snapshot } = fixture();
    const text = serializeCommunityListInspection(snapshot);
    for (const secret of [ROOT, STAFF, CHANNEL, HISTORY, TOKEN]) expect(text).not.toContain(secret);
    expect(text).toContain("redacted:sha256:");
    expect(text).not.toContain("encrypted-ciphertext");
    expect(JSON.parse(text).account_pubkey).toBe(PUBLIC);
    expect(JSON.parse(text).decrypted_fragments[0].document.custom_list_extension).toContain("redacted:");
  });

  it("preserves complete key material and extensions only in the explicit sensitive export", () => {
    const { snapshot } = fixture();
    const text = serializeCommunityListInspection(snapshot, { includePrivateKeys: true });
    for (const secret of [ROOT, STAFF, CHANNEL, HISTORY, TOKEN]) expect(text).toContain(secret);
    const report = JSON.parse(text);
    expect(report.disclosure).toContain("SENSITIVE");
    expect(report.loaded_memberships.entries[0].current).toEqual(material);
    expect(report.cached_fragment_events[0].event.content).toBe("encrypted-ciphertext");
  });

  it("does not mutate SDK snapshots when producing either export", () => {
    const { snapshot } = fixture();
    serializeCommunityListInspection(snapshot);
    serializeCommunityListInspection(snapshot, { includePrivateKeys: true });
    expect(snapshot.loaded_memberships.entries[0].current.community_root).toBe(ROOT);
    expect(snapshot.fragment_document.custom_list_extension).toEqual({ opaqueCredential: TOKEN });
  });

  it("redacts key-like strings in presentation text and nsec values in opaque extensions", () => {
    const { snapshot } = fixture();
    snapshot.membership_summary[0].name = `inline ${ROOT}`;
    snapshot.fragment_document.future = { arbitrary: "nsec1secret-test" };
    const report = serializeCommunityListInspection(snapshot);
    expect(report).not.toContain(ROOT);
    expect(report).not.toContain("nsec1secret-test");
  });

  it("treats extension names that are known only in a different wire scope as opaque", () => {
    const { snapshot } = fixture();
    snapshot.fragment_document.name = TOKEN;
    snapshot.loaded_memberships.entries[0].relays = { credential: TOKEN };
    expect(serializeCommunityListInspection(snapshot)).not.toContain(TOKEN);
  });
});
