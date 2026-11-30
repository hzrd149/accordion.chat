import type { ConcordClient } from "@applesauce/concord";
import type { NostrEvent } from "applesauce-core/helpers";
import {
  canonicalSnapshotBytes,
  communityListEntryByteSize,
  getCommunityList,
  liveCommunities,
} from "@applesauce/concord/helpers";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { stringify } from "./concord-history";

type ListStatus = ConcordClient["communityListSync"]["status"];

/** Read only public SDK state. Never unlock, load history, mutate storage or publish here. */
export function inspectCommunityList(
  client: ConcordClient,
  accountPubkey: string,
  events: readonly NostrEvent[],
  status: ListStatus,
  now = new Date(),
) {
  const memberships = client.memberships();
  const fragments = client.communityListSync.fragments;
  const versions = fragments.indexes.flatMap((index) => {
    const version = fragments.get(index);
    return version ? [{
      ...version,
      dormant: index >= fragments.count,
      stranded_extension_keys: fragments.strandedExtensionKeys(index),
    }] : [];
  });
  // This is the decrypted in-range union, not necessarily the complete relay copy.
  const document = fragments.document;
  const remote = new Map(liveCommunities(document.entries, document.tombstones).map((entry) => [entry.community_id, entry]));
  const local = new Set(memberships.entries.map((entry) => entry.community_id));
  const rows = memberships.entries.map((entry) => {
    const id = entry.community_id;
    const held = remote.get(id);
    const engine = client.getCommunity(id);
    return {
      community_id: id,
      name: entry.current.name,
      added_at: entry.added_at,
      seed_epoch: entry.seed.root_epoch,
      current_epoch: entry.current.root_epoch,
      revision: entry.current.rev ?? 0,
      private_channels: entry.current.channels.length,
      unheld_channels: entry.current.unheld_channels?.length ?? 0,
      prior_roots: entry.current.held_roots?.length ?? 0,
      local_entry_bytes: communityListEntryByteSize(entry),
      engine_phase: engine?.phase$.value ?? "not constructed",
      fragment_indexes: fragments.indexesFor(id),
      comparison: held
        ? canonicalSnapshotBytes(entry.current) === canonicalSnapshotBytes(held.current)
          ? "current snapshot matches decrypted fragment"
          : "current snapshot differs from decrypted fragment"
        : memberships.knowledge === "complete" || memberships.knowledge === "confirmed-empty"
        ? "not in decrypted in-range fragments"
        : "not in held fragments; relay knowledge incomplete",
    };
  });
  const accountEvents = events.filter((event) =>
    event.pubkey === accountPubkey && (event.kind === 33302 || event.kind === 13302));
  const signedFragments = accountEvents.filter((event) => event.kind === 33302);
  const ciphertext = signedFragments.map((event) => {
    const coordinate = event.tags.find((tag) => tag[0] === "d")?.[1];
    const version = versions.find((item) => String(item.index) === coordinate);
    return {
      index: coordinate,
      event,
      encoded_bytes: new TextEncoder().encode(JSON.stringify(event)).length,
      decrypted_version_id: version?.id,
      matches_decrypted_version: version?.id === event.id,
    };
  });
  // A count can be very large: compute totals arithmetically and bound the preview.
  const inRange = versions.filter((version) => !version.dormant);
  const missing: number[] = [];
  let candidate = 0;
  for (const { index } of inRange) {
    while (candidate < index && missing.length < 32) missing.push(candidate++);
    candidate = index + 1;
    if (missing.length === 32) break;
  }
  while (candidate < fragments.count && missing.length < 32) missing.push(candidate++);
  return {
    format: "accordion.community-list-debug",
    schema_version: 1,
    captured_at: now.toISOString(),
    account_pubkey: accountPubkey,
    scope: {
      source: "Public SDK state: loaded local memberships, held decrypted fragments and account list events in the event cache.",
      not_included: "Account signing key, device encryption key, invite list, messages and unrelated browser storage.",
      limitations: "Not a direct IndexedDB dump or an exhaustive relay audit. Locked plaintext and missing fragments are unavailable. Loaded state can differ from disk or relay copies.",
      times: "added_at and removed_at are Unix milliseconds; signed event created_at is Unix seconds.",
      keys: "Runtime material uses hex keys. No signer, network, write or publication is invoked to collect this report.",
    },
    client: { phase: client.phase$.value, unpublished_changes: client.communityListDirty$.value },
    list_status: status,
    summary: {
      live_memberships: memberships.entries.length,
      tombstones: memberships.tombstones.length,
      knowledge: memberships.knowledge,
      locked: memberships.locked,
      pending: memberships.pending,
      declared_fragment_count: fragments.count,
      decrypted_fragment_count: versions.length,
      decrypted_in_range_complete: fragments.complete,
      missing_decrypted_count: Math.max(0, fragments.count - inRange.length),
      missing_decrypted_indexes_preview: missing,
      duplicate_residue: fragments.duplicateResidue,
      dormant_residue: fragments.dormantResidue,
      residue: fragments.residue,
      remote_only_memberships: [...remote.keys()].filter((id) => !local.has(id)),
    },
    membership_summary: rows,
    loaded_memberships: memberships,
    fragment_document: document,
    all_held_fragments_document: fragments.documentAll,
    decrypted_fragments: versions,
    cached_fragment_events: ciphertext,
    unreceived_events: client.communityListSync.unreceived,
    legacy_lists: accountEvents.filter((event) => event.kind === 13302).map((event) => ({
      event, document: getCommunityList(event),
    })),
  };
}

export type CommunityListInspection = ReturnType<typeof inspectCommunityList>;

const SECRET_FIELDS = /^(?:community_root|control_root|prev_root|key|conv_key|signing_root|sk|signer_sk|token|private_key|secret|secret_key|nsec|password)$/i;
const PUBLIC_HEX_FIELDS = new Set([
  "account_pubkey", "community_id", "owner", "owner_salt", "control_pk", "refounder", "pubkey", "id",
  "decrypted_version_id", "candidate_id", "channel_id", "address",
]);
const HEX_KEY = /\b[0-9a-fA-F]{64}\b/g;
const NSEC = /nsec1[023456789acdefghjklmnpqrstuvwxyz]+/gi;

function marker(value: unknown): string {
  try {
    return `redacted:sha256:${bytesToHex(sha256(new TextEncoder().encode(stringify(value) ?? String(value)))).slice(0, 16)}`;
  } catch {
    return "redacted:unserializable";
  }
}

/** Unknown wire extensions are opaque: never assume their names reveal whether they contain secrets. */
const WIRE_FIELDS = {
  document: new Set(["frags", "entries", "tombstones"]),
  entry: new Set(["community_id", "seed", "current", "added_at"]),
  tombstone: new Set(["community_id", "removed_at"]),
  material: new Set([
    "community_id", "owner", "owner_salt", "community_root", "control_pk", "control_root", "root_epoch", "channels",
    "relays", "name", "held_roots", "refounder", "rev", "unheld_channels", "prev_root", "private_history",
  ]),
  channel: new Set(["id", "key", "epoch", "name", "held"]),
  history: new Set(["epoch", "key", "refounder", "retired_at", "prev_root", "candidate_id", "vac", "control_pk", "control_root"]),
  privateHistory: new Set(["channel_id", "epoch", "address", "conv_key", "retired_at", "before_ms"]),
};
type WireScope = keyof typeof WIRE_FIELDS;
const CHILD_SCOPE: Record<string, WireScope> = {
  document: "document", fragment_document: "document", all_held_fragments_document: "document",
  entries: "entry", tombstones: "tombstone", seed: "material", current: "material",
  channels: "channel", unheld_channels: "channel", held: "history", held_roots: "history", private_history: "privateHistory",
};

function redact(value: unknown, key = "", scope?: WireScope): unknown {
  if (SECRET_FIELDS.test(key)) return value == null ? value : marker(value);
  if (/error$/i.test(key) && value != null) return marker(value);
  if (key === "content" || key === "tags") return marker(value);
  if (value instanceof Error) return { name: "Error", detail: "Error details omitted from redacted report." };
  if (value instanceof Uint8Array) return marker(value);
  if (Array.isArray(value)) return value.map((item) => redact(item, key, scope));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([field, item]) => [
      field,
      scope && !WIRE_FIELDS[scope].has(field)
        ? marker(item)
        : redact(item, field, CHILD_SCOPE[field]),
    ]));
  }
  if (typeof value !== "string") return value;
  // Even error strings and inline values can contain key material. Public-key fields remain useful identifiers.
  if (PUBLIC_HEX_FIELDS.has(key) && /^[0-9a-f]{64}$/.test(value)) return value;
  return value.replace(HEX_KEY, (secret) => marker(secret)).replace(NSEC, (secret) => marker(secret));
}

/** Redacted by default. Call with private keys only after an explicit, per-copy confirmation. */
export function serializeCommunityListInspection(
  inspection: CommunityListInspection,
  options: { includePrivateKeys?: boolean } = {},
): string {
  const sensitive = options.includePrivateKeys === true;
  return stringify({
    disclosure: sensitive ? "SENSITIVE: contains private community access/signing keys. Do not publish." : "REDACTED: private keys and opaque document extensions replaced with fingerprints. Account and community metadata remain.",
    ...(sensitive ? inspection : redact(inspection) as object),
  });
}
