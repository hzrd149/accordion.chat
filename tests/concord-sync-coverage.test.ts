import type { ConcordPlaneSyncCoverage } from "@applesauce/concord";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { BehaviorSubject } from "rxjs";
import type { Observable } from "rxjs";
import { describe, expect, it, vi } from "vitest";
import { summarizeRelaySyncMethods, summarizeSyncCoverage } from "../src/helpers/concord-sync-coverage";
import { ConcordDataCoverage } from "../src/components/ConcordDataCoverage";

vi.mock("applesauce-react/hooks", () => ({
  use$: (factory: () => Observable<unknown>) => {
    let value: unknown;
    const subscription = factory().subscribe((next) => { value = next; });
    subscription.unsubscribe();
    return value;
  },
}));

function plane(
  author: string,
  lane: ConcordPlaneSyncCoverage["lane"],
  state: ConcordPlaneSyncCoverage["state"],
  retained = 0,
): ConcordPlaneSyncCoverage {
  return { author, lane, state, retained, relays: {} };
}
const coverage = (...planes: ConcordPlaneSyncCoverage[]) => new Map(planes.map((entry) => [entry.author, entry]));
const html = (
  entries: ReadonlyMap<string, ConcordPlaneSyncCoverage>,
  lane: ConcordPlaneSyncCoverage["lane"],
  historyEnabled = true,
  labels = new Map<string, { name: string; detail?: string }>(),
) => renderToStaticMarkup(createElement(ConcordDataCoverage, {
  community: { syncCoverage$: new BehaviorSubject(entries) },
  lane,
  historyEnabled,
  labels,
}));

describe("Concord data coverage presentation", () => {
  it("keeps current reads independent of slow or failing historical reads", () => {
    const entries = coverage(
      plane("current", "current", "complete", 5),
      plane("old", "history", "syncing", 3),
      plane("older", "history", "error", 2),
    );
    expect(summarizeSyncCoverage(entries, "current")).toEqual({
      total: 1, complete: 1, syncing: 0, incomplete: 0, error: 0, retained: 5,
    });
    expect(summarizeSyncCoverage(entries, "history")).toEqual({
      total: 2, complete: 0, syncing: 1, incomplete: 0, error: 1, retained: 5,
    });
    expect(html(entries, "current")).toContain("Complete");
    expect(html(entries, "current")).not.toContain("failed");
    const history = html(entries, "history");
    expect(history).toContain("Loading");
    expect(history).toContain("1 failed");
    expect(history).not.toContain("Up to date");
  });

  it("does not treat an empty map as completed history", () => {
    expect(html(coverage(), "history")).toContain("No reads yet");
    expect(html(coverage(), "history")).not.toContain("Complete");
    expect(html(coverage(), "history", false)).toContain("Backfill off");
  });

  it("does not infer completion from received events or a successful peer", () => {
    const partial = plane("partial", "current", "incomplete", 42);
    partial.relays = { "wss://ok.example": { state: "complete" }, "wss://bad.example": { state: "error" } };
    const output = html(coverage(partial), "current");
    expect(output).toContain("Partial");
    expect(output).toContain("0/1 reads");
    expect(output).toContain("42 events");
  });

  it("shows failed reads and limits completion claims to discovered planes", () => {
    const output = html(coverage(plane("old", "history", "error")), "history");
    expect(output).toContain("Read failed");
    expect(output).toContain("1 failed");
    expect(output).not.toContain("Complete");
  });

  it("allows forward-session reads to finish even with automatic backfill off", () => {
    const output = html(coverage(plane("prior-current", "history", "syncing")), "history", false);
    expect(output).toContain("Loading");
    expect(output).not.toContain("Backfill off");
  });

  it("counts successful empty relay reads as complete, not as loading", () => {
    const summary = summarizeSyncCoverage(coverage(plane("empty", "current", "complete")), "current");
    expect(summary).toMatchObject({ total: 1, complete: 1, retained: 0, syncing: 0 });
  });

  it("names reads and explains failures without raw stream addresses", () => {
    const failed = plane("a".repeat(64), "history", "error");
    failed.error = new AggregateError([new Error("relay refused")], "History synchronization failed");
    const output = html(coverage(failed, plane("b".repeat(64), "history", "complete")), "history", true,
      new Map([["a".repeat(64), { name: "#general" }]]));
    expect(output).toContain("#general");
    expect(output).toContain("relay refused");
    expect(output).toContain("Other data");
    expect(output).not.toContain("aaaaaaaa");
    expect(output).not.toContain("bbbbbbbb");
    expect(output.indexOf("#general")).toBeLessThan(output.indexOf("Other data"));
  });
});

describe("relay sync methods", () => {
  it("separates negentropy reads from paginated fallbacks and keeps the fallback reason", () => {
    const one = plane("one", "current", "complete");
    one.relays = {
      "wss://fast.example": { state: "complete", method: "negentropy", negentropy: true } as never,
      "wss://slow.example": { state: "complete", method: "request", negentropy: false } as never,
    };
    const two = plane("two", "history", "complete");
    two.relays = {
      "wss://fast.example": { state: "complete", method: "request", negentropy: true, fallbackReason: new Error("NEG-ERR blocked") } as never,
    };
    const methods = summarizeRelaySyncMethods(coverage(one, two));
    expect(methods.get("wss://fast.example")).toEqual({
      negentropy: 1, request: 1, supportsNegentropy: true, fallbackReasons: ["NEG-ERR blocked"],
    });
    expect(methods.get("wss://slow.example")).toEqual({
      negentropy: 0, request: 1, supportsNegentropy: false, fallbackReasons: [],
    });
  });
});
