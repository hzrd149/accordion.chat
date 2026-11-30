import type { ObservedValueOf } from "rxjs";
import type { ConcordCommunity } from "@applesauce/concord";
import { errorText } from "./community-debug-report";

// Plain-language rows for the background operations a Concord community runs,
// read from the SDK's per-owner status streams. Each stream reports only its
// own current obstacles (never a history), so a row with nothing to report is
// healthy, and a stream that hasn't emitted yet is "not reported".

type Value<K extends keyof ConcordCommunity> = ObservedValueOf<ConcordCommunity[K]>;

/** The latest value of each status stream; undefined until it emits. */
export interface OperationStatusInput {
  ingestion?: Value<"ingestionStatus$">;
  material?: Value<"materialStatus$">;
  cleanup?: Value<"cleanupStatus$">;
  expiration?: Value<"expirationStatus$">;
  pins?: Value<"pinMaintenanceStatus$">;
  banlist?: Value<"banlistStatus$">;
  invites?: Value<"inviteRefreshStatus$">;
  migration?: Value<"relayMigrationStatus$">;
}

/** `ok` and `running` are normal; `waiting` resolves by itself; `attention` and `failed` need a look. */
export type OperationState = "ok" | "running" | "waiting" | "attention" | "failed" | "unreported";

/** What an item is about, so the UI can render a name instead of a raw id. */
export type OperationSubject =
  | { kind: "channel"; id: string }
  | { kind: "member"; id: string }
  | { kind: "stream"; id: string }
  | { kind: "link"; id: string }
  | { kind: "text"; id: string };

export interface OperationItem {
  subject?: OperationSubject;
  /** What happened, in a few words. */
  label: string;
  state: OperationState;
  error?: string;
  /** Extra identifiers (wrap ids, head hashes, operation ids) for the report. */
  ref?: string;
}

export interface OperationRow {
  id: keyof OperationStatusInput;
  name: string;
  /** What the operation does, for readers who don't know the SDK. */
  purpose: string;
  state: OperationState;
  /** One line: how it's doing. */
  summary: string;
  items: OperationItem[];
  /** The SDK's recovery for this row, when it has one. */
  retry?: "storage-cleanup";
}

const RANK: Record<OperationState, number> = { ok: 0, unreported: 1, running: 2, waiting: 3, attention: 4, failed: 5 };
const worst = (states: OperationState[], fallback: OperationState = "ok") =>
  states.reduce((a, b) => (RANK[b] > RANK[a] ? b : a), fallback);
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const time = (ms: number) => new Date(ms).toLocaleTimeString();

const MATERIAL_PHASES: Record<string, string> = {
  evidence: "recording evidence",
  "prepare-removal": "preparing a channel removal",
  save: "saving",
  restore: "restoring after a failed write",
  "abort-removal": "undoing a channel removal",
  "commit-removal": "committing a channel removal",
};

function row(
  id: OperationRow["id"], name: string, purpose: string, items: OperationItem[], healthy: string,
  extra: Partial<OperationRow> = {},
): OperationRow {
  const state = extra.state ?? worst(items.map((i) => i.state));
  const summary = extra.summary ?? (items.length ? plural(items.length, "open issue") : healthy);
  return { id, name, purpose, items, ...extra, state, summary };
}

/** One row per operation, in a fixed order. `cid` scopes the account-wide cleanup journal. */
export function operationRows(cid: string, input: OperationStatusInput): OperationRow[] {
  const rows: OperationRow[] = [];
  const unreported = (id: OperationRow["id"], name: string, purpose: string) =>
    row(id, name, purpose, [], "", { state: "unreported", summary: "No status reported yet" });

  // Live intake.
  {
    const name = "Live message intake";
    const purpose = "Admits events arriving from relays into the community's planes.";
    const s = input.ingestion;
    if (!s) rows.push(unreported("ingestion", name, purpose));
    else {
      const items: OperationItem[] = s.failures.map((f) => ({
        subject: { kind: "stream", id: f.author }, label: "Couldn't admit an event", state: "failed", error: errorText(f.error), ref: f.wrapId,
      }));
      if (s.resumeError) items.unshift({ label: "Couldn't resume receiving after a cleanup", state: "failed", error: errorText(s.resumeError) });
      if (s.incomplete) items.unshift({ label: "Too many failures to track; restart sync to get complete coverage", state: "failed" });
      rows.push(row("ingestion", name, purpose, items, "Receiving normally"));
    }
  }

  // Key material.
  {
    const name = "Key material storage";
    const purpose = "Saves this community's keys and membership to this device.";
    const s = input.material;
    if (!s) rows.push(unreported("material", name, purpose));
    else {
      const items: OperationItem[] = [];
      if (s.failure) {
        items.push({
          label: s.failure.outcome === "unknown"
            ? `Unsure whether ${MATERIAL_PHASES[s.failure.phase] ?? s.failure.phase} reached storage`
            : `Failed while ${MATERIAL_PHASES[s.failure.phase] ?? s.failure.phase}`,
          state: s.failure.outcome === "unknown" ? "attention" : "failed",
          error: errorText(s.failure.error),
          ref: s.failure.operationId,
        });
      }
      if (s.kind === "degraded" && s.operationId !== s.failure?.operationId) {
        items.push({ label: `Degraded while ${MATERIAL_PHASES[s.phase] ?? s.phase}`, state: "failed", ref: s.operationId });
      }
      const extra: Partial<OperationRow> = s.kind === "busy" && !items.length
        ? { state: "running", summary: "Writing…" }
        : s.kind === "disposed" && !items.length ? { summary: "Closed" } : {};
      rows.push(row("material", name, purpose, items, "Saved", extra));
    }
  }

  // Local deletion.
  {
    const name = "Local data deletion";
    const purpose = "Deletes local copies after leaving, a removal or a channel losing access.";
    const s = input.cleanup;
    if (!s) rows.push(unreported("cleanup", name, purpose));
    else {
      const ops = s.operations.filter((op) => op.communityId === cid);
      const items: OperationItem[] = ops.map((op) => ({
        subject: op.channelId ? { kind: "channel", id: op.channelId } : undefined,
        label: `${op.channelId ? "Channel" : "Community"} data ${op.state === "failed" ? "couldn't be deleted" : op.state === "running" ? "being deleted" : "queued for deletion"}`
          + (op.completed.length ? ` (${op.completed.join(", ")} done)` : ""),
        state: op.state === "failed" ? "failed" : "running",
        error: errorText(op.error),
        ref: op.id,
      }));
      if (s.journalError) items.unshift({ label: "Couldn't read the deletion journal", state: "failed", error: errorText(s.journalError) });
      const extra: Partial<OperationRow> = {};
      if (!s.journalReady && !s.journalError) Object.assign(extra, { state: worst(items.map((i) => i.state), "running"), summary: "Loading the deletion journal…" });
      if (items.some((i) => i.state === "failed")) extra.retry = "storage-cleanup";
      else if (items.length && !extra.summary) extra.summary = `${plural(items.length, "deletion")} in progress`;
      rows.push(row("cleanup", name, purpose, items, "Nothing to delete", extra));
    }
  }

  // Expiration.
  {
    const name = "Disappearing message purge";
    const purpose = "Removes expired messages from this device (CORD-08).";
    const s = input.expiration;
    if (!s) rows.push(unreported("expiration", name, purpose));
    else {
      const items: OperationItem[] = s.failures.map((f) => ({
        subject: f.partition ? { kind: "text", id: f.partition } : undefined, label: "Sweep failed", state: "failed", error: errorText(f.error),
      }));
      rows.push(row("expiration", name, purpose, items, "Idle", s.running && !items.length ? { state: "running", summary: "Sweeping…" } : {}));
    }
  }

  // Pins.
  {
    const name = "Pin list upkeep";
    const purpose = "Republishes pin lists when pinned messages are edited, deleted or expire.";
    const s = input.pins;
    if (!s) rows.push(unreported("pins", name, purpose));
    else {
      const items = s.map((p): OperationItem => {
        const base = { subject: { kind: "channel", id: p.channelId } as const, ref: p.headHash };
        switch (p.status) {
          case "deferred": return { ...base, label: `Rate-limited; retries at ${time(p.retryAt)}`, state: "waiting" };
          case "blocked": return { ...base, label: "The pin list is from a private era this device can't rewrite", state: "attention" };
          case "skipped": return { ...base, label: "The pin list is over its size cap", state: "attention" };
          default: return { ...base, label: "Upkeep failed", state: "failed", error: errorText(p.error) };
        }
      });
      rows.push(row("pins", name, purpose, items, "Up to date"));
    }
  }

  // Banlist.
  {
    const name = "Ban list repair";
    const purpose = "Re-applies bans so banned members stay removed after a ban list edit.";
    const s = input.banlist;
    if (!s) rows.push(unreported("banlist", name, purpose));
    else {
      const items: OperationItem[] = (s.failures ?? []).map((f) => ({
        subject: { kind: "member", id: f.member }, label: f.intent === 0 ? "Couldn't re-apply a past ban" : "Couldn't apply a ban",
        state: "failed", error: errorText(f.error), ref: f.headHash,
      }));
      rows.push(row("banlist", name, purpose, items, "In sync"));
    }
  }

  // Invites.
  {
    const name = "Invite link refresh";
    const purpose = "Updates your invite links' bundles after keys or relays change.";
    const s = input.invites;
    if (!s) rows.push(unreported("invites", name, purpose));
    else {
      const items: OperationItem[] = s.failures.map((f) => ({
        subject: { kind: "link", id: f.signerPubkey }, label: "Couldn't refresh this link", state: "failed", error: errorText(f.error),
      }));
      rows.push(row("invites", name, purpose, items, "Links up to date"));
    }
  }

  // Relay migration.
  {
    const name = "Relay migration";
    const purpose = "Adopts the community's relay list and copies Control history to new relays.";
    const s = input.migration;
    if (!s) rows.push(unreported("migration", name, purpose));
    else {
      const items: OperationItem[] = [];
      if (s.adoptionError !== undefined) items.push({ label: "Couldn't adopt the relay list", state: "failed", error: errorText(s.adoptionError) });
      if (s.mirrorError !== undefined) items.push({ label: "Couldn't copy Control history to every relay", state: "failed", error: errorText(s.mirrorError) });
      rows.push(row("migration", name, purpose, items, "Relays in sync"));
    }
  }

  return rows;
}

/** Headline for the whole card. */
export function operationsSummary(rows: readonly OperationRow[]): { state: OperationState; text: string } {
  const state = worst(rows.map((r) => r.state));
  const troubled = rows.filter((r) => r.state === "failed" || r.state === "attention").length;
  if (troubled) return { state, text: `${plural(troubled, "operation")} need${troubled === 1 ? "s" : ""} attention` };
  const busy = rows.filter((r) => r.state === "running" || r.state === "waiting").length;
  if (busy) return { state, text: `${busy} running, the rest healthy` };
  return { state, text: rows.every((r) => r.state === "unreported") ? "Waiting for status…" : "All healthy" };
}
