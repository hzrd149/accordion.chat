import type { ConcordPlaneSyncCoverage } from "@applesauce/concord";

/** Finite reads reported so far, not a promise that no more history will be discovered. */
export function summarizeSyncCoverage(
  coverage: ReadonlyMap<string, ConcordPlaneSyncCoverage>,
  lane: ConcordPlaneSyncCoverage["lane"],
) {
  const summary = { total: 0, complete: 0, syncing: 0, incomplete: 0, error: 0, retained: 0 };
  for (const plane of coverage.values()) {
    if (plane.lane !== lane) continue;
    summary.total++;
    summary[plane.state]++;
    summary.retained += plane.retained;
  }
  return summary;
}

/** How finite reads reached one relay, aggregated over every reported read. */
export type RelaySyncMethods = {
  /** Reads reconciled with NIP-77 negentropy. */
  negentropy: number;
  /** Reads that paged through REQ instead. */
  request: number;
  /** Whether the relay advertised NIP-77, once checked by any read. */
  supportsNegentropy?: boolean;
  /** Distinct negentropy failures that forced a REQ fallback. */
  fallbackReasons: string[];
};

/**
 * Concord passes the applesauce sync loader's per-relay status through `relays`, but its public type only
 * declares `state`. Read the loader's `method`/`negentropy`/`fallbackReason` fields defensively.
 */
type LoaderRelayStatus = { method?: unknown; negentropy?: unknown; fallbackReason?: unknown };

export function summarizeRelaySyncMethods(
  coverage: ReadonlyMap<string, ConcordPlaneSyncCoverage>,
  normalize: (url: string) => string = (url) => url,
): Map<string, RelaySyncMethods> {
  const relays = new Map<string, RelaySyncMethods & { reasons: Set<string> }>();
  for (const plane of coverage.values()) {
    for (const [url, raw] of Object.entries(plane.relays)) {
      const status = raw as LoaderRelayStatus;
      const key = normalize(url);
      let entry = relays.get(key);
      if (!entry) relays.set(key, entry = { negentropy: 0, request: 0, fallbackReasons: [], reasons: new Set() });
      if (status.method === "negentropy") entry.negentropy++;
      else if (status.method === "request") entry.request++;
      if (status.negentropy === true) entry.supportsNegentropy = true;
      else if (status.negentropy === false && entry.supportsNegentropy === undefined) entry.supportsNegentropy = false;
      const reason = status.fallbackReason instanceof Error ? status.fallbackReason.message || status.fallbackReason.name
        : typeof status.fallbackReason === "string" ? status.fallbackReason : undefined;
      if (reason) entry.reasons.add(reason);
    }
  }
  return new Map([...relays].map(([url, { reasons, ...entry }]) => [url, { ...entry, fallbackReasons: [...reasons] }]));
}
