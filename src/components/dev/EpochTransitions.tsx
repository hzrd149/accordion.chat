/**
 * Epochs tab of the Control Plane debugger: what each held epoch's control address
 * holds (locally and, on demand, on relays), and an entity-by-entity audit of every
 * Refounding's compaction explaining what was carried, advanced or lost, and why.
 */
import { useCallback, useMemo, useState } from "react";
import { ChevronDown, CloudDownload } from "lucide-react";
import { use$ } from "applesauce-react/hooks";
import { StreamSigners, type ConcordCommunity, type DecodedEvent, type JoinMaterial, type Rumor } from "@applesauce/concord";
import { decodeWrap } from "@applesauce/concord/helpers";
import { pool } from "../../nostr";
import { observeControlByAddress } from "../../services/concord-envelopes";
import { buildChain, dateTime, deriveGenerationKeys, fetchWraps, generationRows, relaysFor, shortHex, stringify } from "../../helpers/concord-history";
import {
  auditTransitions,
  foldEpoch,
  transitionSnapshot,
  type EntityAudit,
  type EntityStatus,
  type EpochEvidence,
  type EpochFold,
  type EpochHead,
  type TransitionAudit,
} from "../../helpers/compaction-audit";
import { tagVal } from "../../helpers/control-debug";
import { toClipboard } from "../../helpers/community-debug-report";
import { CopyButton, DebugSection as Section, Hex, JsonBlock } from "./debug-ui";
import { UserLabel } from "../User";

type RelayResult = { events: DecodedEvent[]; error?: never } | { events?: never; error: string };

/** Per-epoch control evidence from local storage, merged with an optional relay fetch. */
export function useEpochEvidence(community: ConcordCommunity | undefined, material: JoinMaterial | undefined) {
  const local = use$(() => observeControlByAddress(community), [community]) as Map<string, DecodedEvent[]> | undefined;
  const relays = (use$(() => community?.relays$, [community]) as string[] | undefined) ?? [];
  const keys = useMemo(() => (material ? deriveGenerationKeys(material) : []), [material]);
  const rows = useMemo(() => (material ? generationRows(material) : []), [material]);
  const chain = useMemo(() => (material ? buildChain(material) : []), [material]);
  const [remote, setRemote] = useState<Map<number, RelayResult> | null>(null);
  const [fetching, setFetching] = useState(false);

  const fetchRelays = useCallback(async () => {
    if (!material) return;
    setFetching(true);
    const urls = relays.length ? relays : relaysFor(material);
    const out = new Map<number, RelayResult>();
    await Promise.all(rows.map(async (row, i) => {
      const k = keys[i]?.keys;
      if (!k) return;
      const address = k.control.pk;
      const info = k.planes.get(address);
      try {
        const signers = new StreamSigners();
        if (k.control.signing) signers.register([k.control.signing]);
        const wraps = await fetchWraps(pool, urls, [address], signers);
        const events = wraps.flatMap((w) => {
          const d = info ? decodeWrap(w, info.convKey) : null;
          return d ? [{ ...d, wrapAuthor: address }] : [];
        });
        out.set(row.epoch, { events });
      } catch (e) {
        out.set(row.epoch, { error: e instanceof Error ? e.message : String(e) });
      }
    }));
    setRemote(out);
    setFetching(false);
  }, [keys, rows, relays, material]);

  const evidence = useMemo((): EpochEvidence[] => rows.map((row, i) => {
    const k = keys[i];
    const address = k?.keys?.control.pk;
    const origins = new Map<string, Set<"local" | "relay">>();
    const events = new Map<string, DecodedEvent>();
    const add = (list: DecodedEvent[] | undefined, origin: "local" | "relay") => {
      for (const d of list ?? []) {
        if (!events.has(d.rumor.id)) events.set(d.rumor.id, d);
        // Prefer an event that still carries its seal.
        else if (!events.get(d.rumor.id)!.seal && d.seal) events.set(d.rumor.id, d);
        origins.set(d.rumor.id, (origins.get(d.rumor.id) ?? new Set()).add(origin));
      }
    };
    add(address ? local?.get(address) : undefined, "local");
    const r = remote?.get(row.epoch);
    add(r?.events, "relay");
    return {
      epoch: row.epoch,
      material: chain[i] ?? material!,
      address,
      events: [...events.values()],
      retiredAt: row.retiredAt,
      origins,
      error: k?.error,
    };
  }), [rows, keys, chain, local, remote, material]);

  const mapped = new Set(evidence.map((e) => e.address).filter(Boolean));
  const unmapped = [...(local ?? new Map<string, DecodedEvent[]>())].filter(([a]) => !mapped.has(a));

  /** rumor id → epochs whose control address holds it. */
  const epochsByRumor = useMemo(() => {
    const out = new Map<string, number[]>();
    for (const e of evidence) for (const d of e.events) out.set(d.rumor.id, [...(out.get(d.rumor.id) ?? []), e.epoch]);
    return out;
  }, [evidence]);

  return { evidence, rows, remote, fetching, fetchRelays, unmapped, epochsByRumor, loaded: local !== undefined };
}

// ---- rendering ---------------------------------------------------------------

const STATUS_STYLE: Record<EntityStatus, { cls: string; label: string; title: string }> = {
  missing: { cls: "badge-error", label: "missing", title: "Had a head in the previous epoch and is absent from the next" },
  rejected: { cls: "badge-error", label: "rejected", title: "Present in the next epoch, but its fold selects no head" },
  stale: { cls: "badge-error", label: "stale", title: "The next epoch selects an older version than the previous one had" },
  partial: { cls: "badge-error", label: "partial", title: "Some editions reached the next epoch, but not a usable head" },
  "unverified-before": { cls: "badge-warning", label: "unverified before", title: "The previous epoch's own fold had no head, so there was nothing to carry" },
  republished: { cls: "badge-info", label: "republished", title: "Not compacted, but the next epoch has an equal or newer head anyway" },
  retired: { cls: "badge-ghost", label: "retired", title: "Deleted before the transition" },
  advanced: { cls: "badge-success", label: "advanced", title: "Carried, then edited in the next epoch" },
  carried: { cls: "badge-success", label: "carried", title: "Head carried verbatim" },
  new: { cls: "badge-ghost", label: "new", title: "First appears in the next epoch" },
};

function StatusBadge({ status, count }: { status: EntityStatus; count?: number }) {
  const s = STATUS_STYLE[status];
  return (
    <span className={`badge badge-sm ${s.cls} whitespace-nowrap`} title={s.title}>
      {count !== undefined && <strong className="mr-1">{count}</strong>}
      {s.label}
    </span>
  );
}

function HeadCell({ head, editions }: { head?: EpochHead; editions: number }) {
  if (!editions) return <span className="opacity-40">absent</span>;
  if (!head) return <span className="text-warning">no head · {editions} ed.</span>;
  return (
    <span className="whitespace-nowrap">
      v{tagVal(head.rumor, "ev") ?? "?"}{" "}
      <span className={head.verified ? "text-success" : "text-warning"}>{head.removal ? "removal" : head.verified ? "verified" : "displayed"}</span>
      <span className="opacity-50"> · {editions} ed.</span>
    </span>
  );
}

function EditionMatrix({ entity, from, to, retiredAt }: { entity: EntityAudit; from: number; to: number; retiredAt?: number }) {
  const all = new Map<string, Rumor>();
  for (const r of [...entity.prev.editions, ...entity.next.editions]) all.set(r.id, r);
  const prevIds = new Set(entity.prev.editions.map((r) => r.id));
  const nextIds = new Set(entity.next.editions.map((r) => r.id));
  const late = new Set(entity.lateWrites.map((r) => r.id));
  const rumors = [...all.values()].sort((a, b) => Number(tagVal(a, "ev") ?? 0) - Number(tagVal(b, "ev") ?? 0) || a.created_at - b.created_at);
  const mark = (on: boolean, head: boolean) =>
    on ? <span className={head ? "badge badge-xs badge-success" : "badge badge-xs badge-ghost"}>{head ? "head" : "held"}</span> : <span className="opacity-30">—</span>;
  return (
    <div className="overflow-x-auto">
      <table className="table table-xs">
        <thead>
          <tr>
            <th>ev</th>
            <th>rumor</th>
            <th>created</th>
            <th>epoch {from}</th>
            <th>epoch {to}</th>
            <th>author</th>
            <th>content</th>
          </tr>
        </thead>
        <tbody>
          {rumors.map((r) => (
            <tr key={r.id}>
              <td>{tagVal(r, "ev") ?? "?"}</td>
              <td><Hex value={r.id} /></td>
              <td className="whitespace-nowrap">
                {dateTime(r.created_at * 1000)}
                {late.has(r.id) && (
                  <span className="badge badge-xs badge-error ml-1" title={`Published after epoch ${from} retired${retiredAt ? ` (${dateTime(retiredAt * 1000)})` : ""}`}>
                    late write
                  </span>
                )}
              </td>
              <td>{mark(prevIds.has(r.id), entity.prev.head?.rumor.id === r.id)}</td>
              <td>{mark(nextIds.has(r.id), entity.next.head?.rumor.id === r.id)}</td>
              <td><UserLabel pubkey={r.pubkey} /></td>
              <td className="max-w-80 truncate opacity-60" title={r.content}>{r.content || "(empty)"}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function EntityRow({ entity, t, onShowEditions }: { entity: EntityAudit; t: TransitionAudit; onShowEditions?: (eid: string) => void }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="border-t border-base-300 first:border-t-0 py-2">
      <div className="flex flex-wrap items-center gap-2">
        <button className="flex items-center gap-2 text-left min-w-0" onClick={() => setOpen((v) => !v)}>
          <ChevronDown size={14} className={`shrink-0 transition-transform ${open ? "" : "-rotate-90"}`} />
          <StatusBadge status={entity.status} />
          <span className="badge badge-sm badge-outline whitespace-nowrap">{entity.label}</span>
          {entity.name && <strong className="truncate">{entity.name}</strong>}
        </button>
        <Hex value={entity.eid} />
        <span className="flex items-center gap-1 opacity-80">
          <span className="opacity-50">ep {t.from}:</span>
          <HeadCell head={entity.prev.head} editions={entity.prev.editions.length} />
          <span className="opacity-50 ml-2">ep {t.to}:</span>
          <HeadCell head={entity.next.head} editions={entity.next.editions.length} />
        </span>
        {onShowEditions && (
          <button className="btn btn-ghost btn-xs ml-auto" onClick={() => onShowEditions(entity.eid)}>Editions</button>
        )}
      </div>
      <p className={`pl-6 mt-1 ${entity.problem ? "" : "opacity-60"}`}>{entity.reason}</p>
      {open && (
        <div className="pl-6 pt-2 flex flex-col gap-2">
          <EditionMatrix entity={entity} from={t.from} to={t.to} retiredAt={t.retiredAt} />
          <JsonBlock json={stringify(transitionSnapshot({ ...t, entities: [entity] }).entities[0])} maxHeight="max-h-[30vh]" />
        </div>
      )}
    </div>
  );
}

function TransitionCard({ t, refounder, onShowEditions }: { t: TransitionAudit; refounder?: string; onShowEditions?: (eid: string) => void }) {
  const [problemsOnly, setProblemsOnly] = useState(t.problems > 0);
  const shown = t.entities.filter((e) => !problemsOnly || e.problem);
  const statuses = (Object.keys(t.summary) as EntityStatus[]).filter((s) => t.summary[s] > 0);
  return (
    <div className="border border-base-300 rounded-box p-3 flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <strong className="text-lg">Epoch {t.from} → {t.to}</strong>
        {t.problems > 0
          ? <span className="badge badge-error">{t.problems} problem{t.problems === 1 ? "" : "s"}</span>
          : <span className="badge badge-success">clean</span>}
        <span className="ml-auto">
          <CopyButton text={() => toClipboard(transitionSnapshot(t, problemsOnly))} label={problemsOnly ? "Copy problems" : "Copy all"} className="btn-ghost btn-sm" />
        </span>
      </div>
      <div className="flex flex-wrap gap-x-6 gap-y-1 opacity-80">
        <span>retired {t.retiredAt ? dateTime(t.retiredAt * 1000) : "— (not recorded)"}</span>
        {refounder && <span className="flex items-center gap-1">refounder <UserLabel pubkey={refounder} /></span>}
        <span>{t.counts.prev} rumors in {t.from} · {t.counts.next} in {t.to} · {t.counts.carried} in both</span>
        {t.counts.lateWrites > 0 && <span className="text-error">{t.counts.lateWrites} late write(s) to epoch {t.from}</span>}
      </div>
      {t.prevIncomplete && (
        <p className="text-warning">Epoch {t.from}'s fold is incomplete: a Refounder in this state must abort, so this compaction was folded from partial evidence.</p>
      )}
      {t.counts.prev === 0 && (
        <p className="text-warning">No evidence held for epoch {t.from}: fetch from relays to compare it.</p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {statuses.map((s) => <StatusBadge key={s} status={s} count={t.summary[s]} />)}
        <label className="flex items-center gap-2 cursor-pointer ml-auto">
          <input type="checkbox" className="checkbox checkbox-sm" checked={problemsOnly} onChange={(e) => setProblemsOnly(e.target.checked)} />
          problems only
        </label>
      </div>
      {shown.length === 0
        ? <p className="opacity-60">{problemsOnly ? "No problems in this transition." : "No entities."}</p>
        : <div>{shown.map((e) => <EntityRow key={e.key} entity={e} t={t} onShowEditions={onShowEditions} />)}</div>}
    </div>
  );
}

function foldSummary(f: EpochFold) {
  if (f.error) return <span className="text-error">{f.error}</span>;
  let verified = 0;
  for (const h of f.heads.values()) if (h.verified) verified++;
  return (
    <span className="whitespace-nowrap">
      {verified} verified · {f.heads.size - verified} displayed-only
      {f.suspended.size > 0 && <span className="text-warning"> · {f.suspended.size} suspended</span>}
      {f.pending.length > 0 && <span className="text-warning"> · {f.pending.length} pending</span>}
      {f.incomplete && <span className="text-warning"> · incomplete</span>}
    </span>
  );
}

export function EpochsPanel({
  material,
  evidence: ev,
  onShowEditions,
}: {
  material: JoinMaterial;
  evidence: ReturnType<typeof useEpochEvidence>;
  onShowEditions?: (eid: string) => void;
}) {
  const { evidence, rows, remote, fetching, fetchRelays, unmapped, loaded } = ev;
  const folds = useMemo(() => evidence.map((e) => foldEpoch(e)), [evidence]);
  const transitions = useMemo(() => auditTransitions(folds).reverse(), [folds]);
  const originCount = (e: EpochEvidence, origin: "local" | "relay") => [...(e.origins?.values() ?? [])].filter((s) => s.has(origin)).length;

  return (
    <div className="flex flex-col gap-6">
      <Section
        title="Control evidence per epoch"
        summary={`${rows.length} held`}
        copy={() =>
          toClipboard(evidence.map((e, i) => ({
            epoch: e.epoch,
            address: e.address,
            retired_at: e.retiredAt,
            local: originCount(e, "local"),
            relay: remote ? originCount(e, "relay") : undefined,
            relay_error: remote?.get(e.epoch)?.error,
            fold: { heads: folds[i].heads.size, suspended: [...folds[i].suspended], pending: folds[i].pending, incomplete: folds[i].incomplete, error: folds[i].error },
          })))}
      >
        <div className="flex flex-wrap items-center gap-2 mb-2">
          <p className="opacity-70 flex-1 min-w-64">
            Each epoch is folded on its own, as a fresh reader of that epoch's control address would. Local evidence is what this device
            stored; fetch from relays to see what a new member would actually get.
          </p>
          <button className="btn btn-sm gap-1" disabled={fetching} onClick={fetchRelays}>
            <CloudDownload size={14} /> {fetching ? "Fetching…" : remote ? "Refetch from relays" : "Fetch from relays"}
          </button>
        </div>
        {!loaded && <p className="opacity-60">Reading local envelopes…</p>}
        <div className="overflow-x-auto">
          <table className="table text-base">
            <thead>
              <tr>
                <th>Epoch</th>
                <th>Control address</th>
                <th>Local</th>
                <th>Relays</th>
                <th>Independent fold</th>
              </tr>
            </thead>
            <tbody>
              {evidence.map((e, i) => {
                const r = remote?.get(e.epoch);
                return (
                  <tr key={e.epoch} className={e.epoch === material.root_epoch ? "bg-base-200" : undefined}>
                    <td className="whitespace-nowrap">
                      {e.epoch}
                      {e.epoch === material.root_epoch && <span className="badge badge-primary badge-sm ml-1">current</span>}
                      {rows[i]?.gapBefore && <span className="badge badge-warning badge-sm ml-1" title="The epoch before this one is not held">gap</span>}
                    </td>
                    <td>{e.error ? <span className="text-error">{e.error}</span> : <Hex value={e.address} />}</td>
                    <td>{originCount(e, "local")}</td>
                    <td>{!remote ? <span className="opacity-40">—</span> : r?.error ? <span className="text-error" title={r.error}>failed</span> : originCount(e, "relay")}</td>
                    <td>{foldSummary(folds[i])}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        {unmapped.length > 0 && (
          <p className="text-warning mt-2">
            {unmapped.reduce((n, [, list]) => n + list.length, 0)} stored control rumor(s) sit at {unmapped.length} address(es) that match no
            held epoch ({unmapped.map(([a]) => shortHex(a)).join(", ")}): their epoch's root is no longer in this device's material.
          </p>
        )}
      </Section>

      <Section title="Transitions" summary={transitions.length ? `${transitions.reduce((n, t) => n + t.problems, 0)} problems` : "none"}>
        {transitions.length === 0 ? (
          <p className="opacity-60">Only one epoch is held, so there is no transition to audit.</p>
        ) : (
          <div className="flex flex-col gap-4">
            {transitions.map((t) => (
              <TransitionCard
                key={`${t.from}-${t.to}`}
                t={t}
                refounder={rows.find((r) => r.epoch === t.to)?.refounder}
                onShowEditions={onShowEditions}
              />
            ))}
          </div>
        )}
      </Section>
    </div>
  );
}
