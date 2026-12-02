/**
 * Epoch-transition audit for the Control Plane debugger: fold each held epoch's
 * control evidence on its own, then compare every entity's head across each
 * Refounding (CORD-06 compaction) to show what was carried, what advanced, and
 * what went missing, with the most likely reason.
 *
 * Each epoch is folded independently, as a fresh reader of that epoch's address
 * would. The community's live fold also restores floors from earlier sessions, so
 * the current epoch may differ slightly from the live Verification tab.
 */
import type { CommunityState, ControlPendingEvidence, DecodedEvent, JoinMaterial, Rumor } from "@applesauce/concord";
import { foldControl } from "@applesauce/concord/helpers";
import { compareRumorEditions, tagVal, vskLabel } from "./control-debug";

/** The control evidence one held epoch has, from local storage and/or relays. */
export type EpochEvidence = {
  epoch: number;
  material: JoinMaterial;
  /** The epoch's control address, when derivable. */
  address?: string;
  events: DecodedEvent[];
  /** Unix seconds this epoch's root retired (the Refounding that left it), when recorded. */
  retiredAt?: number;
  /** Where the events came from: rumor id → sources that returned it. */
  origins?: Map<string, Set<"local" | "relay">>;
  error?: string;
};

/** One entity's selected head in one epoch's fold. */
export type EpochHead = { rumor: Rumor; verified: boolean; removal: boolean };

/** One epoch's independent fold, reduced to what the audit compares. */
export type EpochFold = {
  epoch: number;
  events: DecodedEvent[];
  retiredAt?: number;
  heads: Map<string, EpochHead>;
  suspended: Set<string>;
  pending: ControlPendingEvidence[];
  incomplete: boolean;
  error?: string;
};

export function foldEpoch(evidence: EpochEvidence, nowMs = Date.now()): EpochFold {
  const base = {
    epoch: evidence.epoch,
    events: evidence.events,
    retiredAt: evidence.retiredAt,
    heads: new Map<string, EpochHead>(),
    suspended: new Set<string>(),
    pending: [],
    incomplete: false,
  };
  if (evidence.error) return { ...base, error: evidence.error };
  let state: CommunityState;
  try {
    state = foldControl(evidence.events, evidence.material, undefined, { nowMs });
  } catch (e) {
    return { ...base, error: e instanceof Error ? e.message : String(e) };
  }
  return { ...base, ...foldHeads(state) };
}

/** Reduce a folded state to verified/displayed heads per entity. */
export function foldHeads(state: CommunityState): Pick<EpochFold, "heads" | "suspended" | "pending" | "incomplete"> {
  const cv = state.controlVerification;
  const heads = new Map<string, EpochHead>();
  state.heads?.forEach((d, eid) => heads.set(eid, { rumor: d.rumor, verified: false, removal: false }));
  cv?.heads.forEach((h) => heads.set(h.eid, { rumor: h.edition.rumor, verified: true, removal: false }));
  cv?.removals.forEach((h) => {
    if (!heads.has(h.eid)) heads.set(h.eid, { rumor: h.edition.rumor, verified: true, removal: true });
    else heads.get(h.eid)!.removal = heads.get(h.eid)!.rumor.id === h.edition.rumor.id;
  });
  return {
    heads,
    suspended: new Set(cv?.suspended ?? []),
    pending: [...(cv?.pending ?? [])],
    incomplete: !!cv?.incomplete,
  };
}

// ---- transition audit ------------------------------------------------------

export type EntityStatus =
  | "carried"
  | "advanced"
  | "republished"
  | "retired"
  | "new"
  | "missing"
  | "rejected"
  | "stale"
  | "unverified-before"
  | "partial";

/** Statuses that mean the transition lost or broke something. */
export const PROBLEM_STATUSES: ReadonlySet<EntityStatus> = new Set(["missing", "rejected", "stale", "unverified-before", "partial"]);

export type EntitySide = {
  /** Every edition of this entity the epoch holds, ordered by version. */
  editions: Rumor[];
  head?: EpochHead;
  suspended: boolean;
  pending: ControlPendingEvidence[];
};

export type EntityAudit = {
  key: string;
  vsk: string;
  eid: string;
  label: string;
  name?: string;
  status: EntityStatus;
  problem: boolean;
  /** Plain-language explanation of the status. */
  reason: string;
  prev: EntitySide;
  next: EntitySide;
  /** Editions of this entity present in both epochs (re-wrapped by the compaction). */
  carried: Rumor[];
  /** Editions published to the previous epoch after it retired, which never reached the next. */
  lateWrites: Rumor[];
};

export type TransitionAudit = {
  from: number;
  to: number;
  retiredAt?: number;
  /** Distinct rumors in each epoch, and how many appear in both. */
  counts: { prev: number; next: number; carried: number; lateWrites: number };
  /** The previous fold could not settle; a Refounder in this state must abort. */
  prevIncomplete: boolean;
  entities: EntityAudit[];
  summary: Record<EntityStatus, number>;
  problems: number;
};

const STATUS_ORDER: EntityStatus[] = [
  "missing",
  "rejected",
  "stale",
  "partial",
  "unverified-before",
  "republished",
  "retired",
  "advanced",
  "carried",
  "new",
];

function entityKey(r: Rumor): { key: string; vsk: string; eid: string } | undefined {
  const vsk = tagVal(r, "vsk");
  const eid = tagVal(r, "eid");
  if (vsk === undefined || eid === undefined) return undefined;
  return { key: `${vsk}:${eid}`, vsk, eid };
}

function version(r: Rumor | undefined): bigint {
  try {
    return BigInt(tagVal(r ?? { tags: [] }, "ev") ?? "0");
  } catch {
    return 0n;
  }
}

function readName(r: Rumor | undefined): string | undefined {
  if (!r) return undefined;
  try {
    const body = JSON.parse(r.content) as unknown;
    if (body && typeof body === "object" && "name" in body && typeof body.name === "string") return body.name;
  } catch {
    // Sealed or non-JSON content carries no readable name.
  }
  return undefined;
}

function isDeletion(r: Rumor | undefined): boolean {
  if (!r) return false;
  try {
    const body = JSON.parse(r.content) as unknown;
    return !!body && typeof body === "object" && "deleted" in body && body.deleted === true;
  } catch {
    return false;
  }
}

function groupEditions(events: DecodedEvent[]): Map<string, { vsk: string; eid: string; editions: Rumor[] }> {
  const out = new Map<string, { vsk: string; eid: string; editions: Rumor[] }>();
  const seen = new Set<string>();
  for (const d of events) {
    if (seen.has(d.rumor.id)) continue;
    seen.add(d.rumor.id);
    const k = entityKey(d.rumor);
    if (!k) continue;
    if (!out.has(k.key)) out.set(k.key, { vsk: k.vsk, eid: k.eid, editions: [] });
    out.get(k.key)!.editions.push(d.rumor);
  }
  for (const e of out.values()) e.editions.sort(compareRumorEditions);
  return out;
}

const pendingText = (p: ControlPendingEvidence[]) =>
  p.map((x) => `${x.reason}${x.version !== undefined ? ` (v${String(x.version)})` : ""}`).join(", ");

function foldTrouble(side: EntitySide): string {
  const parts: string[] = [];
  if (side.suspended) parts.push("suspended");
  if (side.pending.length) parts.push(`pending evidence: ${pendingText(side.pending)}`);
  return parts.length ? ` (${parts.join("; ")})` : "";
}

const time = (seconds: number) => new Date(seconds * 1000).toLocaleString([], { dateStyle: "medium", timeStyle: "medium" });

function classify(
  prev: EntitySide,
  next: EntitySide,
  carried: Rumor[],
  lateWrites: Rumor[],
  from: number,
  to: number,
): { status: EntityStatus; reason: string } {
  const p = prev.head;
  const n = next.head;
  const pv = version(p?.rumor);
  const nv = version(n?.rumor);
  const nextIds = new Set(next.editions.map((r) => r.id));

  if (!prev.editions.length) {
    return n
      ? { status: "new", reason: `First appears in epoch ${to}.` }
      : { status: "rejected", reason: `Only in epoch ${to}, and its fold selects no head${foldTrouble(next)}.` };
  }
  if (!p) {
    if (n) {
      return {
        status: "republished",
        reason: `Epoch ${from}'s fold selected no head${foldTrouble(prev)}, but epoch ${to} has v${nv} as its head.`,
      };
    }
    return {
      status: "unverified-before",
      reason: `Epoch ${from}'s own fold selected no head for it${foldTrouble(prev)}, so a Refounder folding epoch ${from} had nothing to carry.`,
    };
  }
  const headCarried = nextIds.has(p.rumor.id);
  const late = lateWrites.some((r) => r.id === p.rumor.id);
  if (headCarried) {
    if (!n) {
      return {
        status: "rejected",
        reason: `Epoch ${from}'s head v${pv} was carried into epoch ${to}, but epoch ${to}'s fold does not select it${foldTrouble(next)}.`,
      };
    }
    if (n.rumor.id === p.rumor.id) return { status: "carried", reason: `Head v${pv} was carried verbatim.` };
    if (nv >= pv) return { status: "advanced", reason: `Head v${pv} was carried, then edited in epoch ${to} to v${nv}.` };
    return {
      status: "stale",
      reason: `Head v${pv} was carried, but epoch ${to} selects older v${nv}${foldTrouble(next)}.`,
    };
  }
  if ((p.removal || isDeletion(p.rumor)) && !next.editions.length) {
    return { status: "retired", reason: `Deleted in epoch ${from} (v${pv}); the deletion was not carried, so the entity is absent in epoch ${to}.` };
  }
  const why = late
    ? `Its head v${pv} was published to epoch ${from} at ${time(p.rumor.created_at)}, after that epoch retired, so the compaction could never include it (a device was still writing to the old epoch).`
    : carried.length
    ? `The compaction carried ${carried.length} older edition(s) but not head v${pv}: the Refounder's fold chose an older head.`
    : `The compaction did not carry head v${pv}: the Refounder's fold did not have it as a verified head, or the compaction was incomplete.`;
  if (!next.editions.length) return { status: "missing", reason: `Absent from epoch ${to}. ${why}` };
  if (n && nv >= pv) {
    return { status: "republished", reason: `Head v${pv} was not compacted, but epoch ${to} independently holds v${nv}.` };
  }
  if (n) return { status: "stale", reason: `Epoch ${to} selects v${nv}, older than epoch ${from}'s v${pv}. ${why}` };
  return {
    status: "partial",
    reason: `Epoch ${to} holds ${next.editions.length} edition(s) but its fold selects no head${foldTrouble(next)}. ${why}`,
  };
}

/** Compare every entity's head across one transition, `prev` → `next`. */
export function auditTransition(prev: EpochFold, next: EpochFold): TransitionAudit {
  const prevGroups = groupEditions(prev.events);
  const nextGroups = groupEditions(next.events);
  const nextIds = new Set(next.events.map((d) => d.rumor.id));
  const prevIds = new Set(prev.events.map((d) => d.rumor.id));
  const isLate = (r: Rumor) => prev.retiredAt !== undefined && r.created_at > prev.retiredAt && !nextIds.has(r.id);

  const keys = new Set([...prevGroups.keys(), ...nextGroups.keys()]);
  const entities: EntityAudit[] = [];
  for (const key of keys) {
    const pg = prevGroups.get(key);
    const ng = nextGroups.get(key);
    const vsk = (pg ?? ng)!.vsk;
    const eid = (pg ?? ng)!.eid;
    const side = (fold: EpochFold, editions: Rumor[] = []): EntitySide => {
      const head = fold.heads.get(eid);
      return {
        editions,
        head: head && entityKey(head.rumor)?.key === key ? head : undefined,
        suspended: fold.suspended.has(eid),
        pending: fold.pending.filter((x) => x.eid === eid),
      };
    };
    const prevSide = side(prev, pg?.editions);
    const nextSide = side(next, ng?.editions);
    const carried = (pg?.editions ?? []).filter((r) => nextIds.has(r.id));
    const lateWrites = (pg?.editions ?? []).filter(isLate);
    const { status, reason } = classify(prevSide, nextSide, carried, lateWrites, prev.epoch, next.epoch);
    const named = [nextSide.head?.rumor, prevSide.head?.rumor, ...[...(ng?.editions ?? [])].reverse(), ...[...(pg?.editions ?? [])].reverse()]
      .map(readName)
      .find((x) => x !== undefined);
    entities.push({
      key,
      vsk,
      eid,
      label: vskLabel(vsk),
      name: named,
      status,
      problem: PROBLEM_STATUSES.has(status),
      reason,
      prev: prevSide,
      next: nextSide,
      carried,
      lateWrites,
    });
  }
  entities.sort((a, b) =>
    STATUS_ORDER.indexOf(a.status) - STATUS_ORDER.indexOf(b.status) || Number(a.vsk) - Number(b.vsk) ||
    a.eid.localeCompare(b.eid)
  );
  const summary = Object.fromEntries(STATUS_ORDER.map((s) => [s, 0])) as Record<EntityStatus, number>;
  for (const e of entities) summary[e.status]++;
  return {
    from: prev.epoch,
    to: next.epoch,
    retiredAt: prev.retiredAt,
    counts: {
      prev: prevIds.size,
      next: nextIds.size,
      carried: [...prevIds].filter((id) => nextIds.has(id)).length,
      lateWrites: entities.reduce((n, e) => n + e.lateWrites.length, 0),
    },
    prevIncomplete: prev.incomplete,
    entities,
    summary,
    problems: entities.filter((e) => e.problem).length,
  };
}

/** Pair each held epoch with the next one and audit every transition, oldest first. */
export function auditTransitions(folds: EpochFold[]): TransitionAudit[] {
  const sorted = [...folds].sort((a, b) => a.epoch - b.epoch);
  return sorted.slice(1).map((next, i) => auditTransition(sorted[i], next));
}

/** A copyable JSON view of one transition, with rumors reduced to their identity. */
export function transitionSnapshot(t: TransitionAudit, problemsOnly = false) {
  const brief = (r: Rumor | undefined) =>
    r && { id: r.id, ev: tagVal(r, "ev"), ep: tagVal(r, "ep"), created_at: r.created_at, author: r.pubkey };
  return {
    from: t.from,
    to: t.to,
    retired_at: t.retiredAt,
    counts: t.counts,
    prev_incomplete: t.prevIncomplete,
    summary: t.summary,
    entities: t.entities.filter((e) => !problemsOnly || e.problem).map((e) => ({
      entity: e.label,
      vsk: e.vsk,
      eid: e.eid,
      name: e.name,
      status: e.status,
      reason: e.reason,
      prev: { editions: e.prev.editions.length, head: brief(e.prev.head?.rumor), verified: e.prev.head?.verified, suspended: e.prev.suspended, pending: e.prev.pending },
      next: { editions: e.next.editions.length, head: brief(e.next.head?.rumor), verified: e.next.head?.verified, suspended: e.next.suspended, pending: e.next.pending },
      carried: e.carried.map(brief),
      late_writes: e.lateWrites.map(brief),
    })),
  };
}
