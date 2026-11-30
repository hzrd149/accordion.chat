import type { ConcordCommunity, ConcordPlaneSyncCoverage } from "@applesauce/concord";
import { use$ } from "applesauce-react/hooks";
import { Loader2 } from "lucide-react";
import { asyncScheduler, throttleTime } from "rxjs";
import type { PlaneLabel } from "../helpers/concord-plane-labels";
import { summarizeSyncCoverage } from "../helpers/concord-sync-coverage";

const EMPTY = new Map<string, ConcordPlaneSyncCoverage>();
type Lane = ConcordPlaneSyncCoverage["lane"];

/** Subscribe only in this panel: background progress must not rerender chat or its composer. */
export function ConcordDataCoverage({ community, lane, historyEnabled, labels }: {
  community: Pick<ConcordCommunity, "syncCoverage$">;
  lane: Lane;
  historyEnabled: boolean;
  /** Readable names by read-stream address. */
  labels: ReadonlyMap<string, PlaneLabel>;
}) {
  const coverage = use$(() => community.syncCoverage$.pipe(
    throttleTime(150, asyncScheduler, { leading: true, trailing: true }),
  ), [community]) ?? EMPTY;
  const summary = summarizeSyncCoverage(coverage, lane);
  const label = summary.syncing ? "Loading"
    : summary.error ? "Read failed"
    : summary.incomplete ? "Partial"
    : summary.total ? "Complete"
    : lane === "history" && !historyEnabled ? "Backfill off" : "No reads yet";
  const tone = summary.error || summary.incomplete ? "badge-warning"
    : summary.syncing ? "badge-info"
    : summary.total ? "badge-success" : "badge-ghost";
  const problems = [
    summary.incomplete && `${summary.incomplete} incomplete`,
    summary.error && `${summary.error} failed`,
  ].filter(Boolean).join(" · ");
  return (
    <section className="min-w-0">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b border-base-300 px-4 py-2">
        <span className="text-base-content/70 tabular-nums">
          {summary.total > 0
            ? <>{summary.complete}/{summary.total} reads · {summary.retained} events{problems && <span className="text-warning"> · {problems}</span>}</>
            : lane === "history" && !historyEnabled ? "History backfill is turned off." : "Nothing has been read yet."}
        </span>
        <span className={`badge badge-soft badge-sm ${tone}`}>
          {summary.syncing > 0 && <Loader2 size={12} className="motion-safe:animate-spin" aria-hidden="true" />}
          {label}
        </span>
      </div>
      {summary.total > 0 && <ul className="divide-y divide-base-300">
        {lanePlanes(coverage, lane, labels).map(({ plane, label }) => <PlaneRead key={plane.author} plane={plane} label={label} />)}
      </ul>}
    </section>
  );
}

const stateOrder: Record<ConcordPlaneSyncCoverage["state"], number> = { error: 0, incomplete: 1, syncing: 2, complete: 3 };
const stateTone: Record<ConcordPlaneSyncCoverage["state"], string> = {
  error: "badge-error", incomplete: "badge-warning", syncing: "badge-info", complete: "badge-success",
};
const stateLabel: Record<ConcordPlaneSyncCoverage["state"], string> = {
  error: "Failed", incomplete: "Incomplete", syncing: "Loading", complete: "Complete",
};

const OTHER: PlaneLabel = { name: "Other data" };

/** Problem reads first so failures are visible without scrolling. */
function lanePlanes(coverage: ReadonlyMap<string, ConcordPlaneSyncCoverage>, lane: Lane, labels: ReadonlyMap<string, PlaneLabel>) {
  return [...coverage.values()]
    .filter((plane) => plane.lane === lane)
    .map((plane) => ({ plane, label: labels.get(plane.author) ?? OTHER }))
    .sort((a, b) => stateOrder[a.plane.state] - stateOrder[b.plane.state]
      || a.label.name.localeCompare(b.label.name)
      || (b.plane.epoch ?? 0) - (a.plane.epoch ?? 0));
}

/** Readable failure text, expanding aggregated per-relay causes. */
function errorLines(error: unknown, depth = 0): string[] {
  if (error === undefined || error === null || depth > 3) return [];
  if (error instanceof AggregateError) {
    return [error.message || error.name, ...error.errors.flatMap((e) => errorLines(e, depth + 1).map((line) => `• ${line}`))];
  }
  if (error instanceof Error) {
    return [error.message || error.name, ...errorLines(error.cause, depth + 1)];
  }
  if (typeof error === "string") return [error];
  if (typeof error === "object" && "message" in error && typeof error.message === "string") return [error.message];
  return ["Unknown error"];
}

function relayLabel(url: string) {
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
}

const relayStateLabel: Record<string, string> = {
  complete: "complete", incomplete: "incomplete", error: "failed", failed: "failed",
  cancelled: "cancelled", timeout: "timed out", syncing: "loading", pending: "waiting",
};

function PlaneRead({ plane, label }: { plane: ConcordPlaneSyncCoverage; label: PlaneLabel }) {
  const errors = [...new Set(errorLines(plane.error))];
  const troubledRelays = Object.entries(plane.relays).filter(([, relay]) => relay.state !== "complete");
  const ingestion = plane.ingestion;
  const problems = ingestion ? [
    ingestion.rejected > 0 && `${ingestion.rejected} rejected as invalid`,
    ingestion.routeRejected > 0 && `${ingestion.routeRejected} not accepted`,
    ingestion.routeFailed > 0 && `${ingestion.routeFailed} could not be saved`,
  ].filter((text): text is string => !!text) : [];
  return (
    <li className="space-y-1 px-4 py-2">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <span className="min-w-0 wrap-anywhere">
          {label.name}
          {label.detail && <span className="text-base-content/70"> · {label.detail}</span>}
        </span>
        <span className="flex flex-wrap items-center gap-2 text-sm">
          {plane.epoch !== undefined && <span className="text-base-content/70 tabular-nums">Epoch {plane.epoch}</span>}
          <span className="text-base-content/70 tabular-nums">{plane.retained} events</span>
          <span className={`badge badge-soft badge-sm ${stateTone[plane.state]}`}>{stateLabel[plane.state]}</span>
        </span>
      </div>
      {errors.length > 0 && <p className="whitespace-pre-line text-sm text-error wrap-anywhere">{errors.join("\n")}</p>}
      {troubledRelays.length > 0 && <p className="text-sm text-warning wrap-anywhere">
        {troubledRelays.map(([url, relay]) => `${relayLabel(url)} ${relayStateLabel[relay.state] ?? relay.state}`).join(" · ")}
      </p>}
      {problems.length > 0 && <p className="text-sm text-warning">{problems.join(" · ")}</p>}
    </li>
  );
}
