import { describe, expect, it } from "vitest";
import { operationRows, operationsSummary, type OperationStatusInput } from "./operation-status";

const healthy: OperationStatusInput = {
  ingestion: { failures: [], incomplete: false },
  material: { kind: "idle" },
  cleanup: { journalReady: true, operations: [] },
  expiration: { running: false, failures: [] },
  pins: [],
  banlist: {},
  invites: { failures: [] },
  migration: {},
};
const byId = (input: OperationStatusInput) => Object.fromEntries(operationRows("cid", input).map((r) => [r.id, r]));

describe("operationRows", () => {
  it("reports every operation healthy with nothing to show", () => {
    const rows = operationRows("cid", healthy);
    expect(rows.map((r) => r.state)).toEqual(Array(8).fill("ok"));
    expect(operationsSummary(rows).text).toBe("All healthy");
  });

  it("marks streams that haven't emitted as unreported", () => {
    const rows = operationRows("cid", {});
    expect(rows.every((r) => r.state === "unreported")).toBe(true);
    expect(operationsSummary(rows).text).toBe("Waiting for status…");
  });

  it("turns failures into readable items", () => {
    const rows = byId({
      ...healthy,
      ingestion: { failures: [{ author: "a", wrapId: "w", error: new Error("bad seal") }], incomplete: false },
      pins: [
        { channelId: "c", headHash: "h", status: "deferred", reason: "rate-limited", retryAt: 0 },
        { channelId: "d", headHash: "h", status: "skipped", reason: "over-cap" },
      ],
      material: { kind: "idle", failure: { operationId: "op", phase: "save", outcome: "unknown" } },
      banlist: { failures: [{ headHash: "h", member: "m", intent: 0, error: "nope" }] },
    });
    expect(rows.ingestion).toMatchObject({ state: "failed", summary: "1 open issue" });
    expect(rows.ingestion.items[0]).toMatchObject({ subject: { kind: "stream", id: "a" }, error: "Error: bad seal", ref: "w" });
    expect(rows.pins.items.map((i) => i.state)).toEqual(["waiting", "attention"]);
    expect(rows.pins.state).toBe("attention");
    expect(rows.material.items[0]).toMatchObject({ state: "attention", label: "Unsure whether saving reached storage" });
    expect(rows.banlist.items[0]).toMatchObject({ subject: { kind: "member", id: "m" }, label: "Couldn't re-apply a past ban" });
  });

  it("scopes cleanup to this community and offers a retry for failures", () => {
    const rows = byId({
      ...healthy,
      cleanup: {
        journalReady: true,
        operations: [
          { id: "1", communityId: "cid", channelId: "c", phase: "committed", completed: [], fenced: true, state: "failed", error: "io" },
          { id: "2", communityId: "other", phase: "prepared", completed: [], fenced: true, state: "pending" },
        ],
      },
    });
    expect(rows.cleanup.items).toHaveLength(1);
    expect(rows.cleanup).toMatchObject({ state: "failed", retry: "storage-cleanup" });
  });

  it("shows running work without flagging it", () => {
    const rows = operationRows("cid", { ...healthy, material: { kind: "busy", operationId: "x" }, expiration: { running: true, failures: [] } });
    expect(operationsSummary(rows)).toEqual({ state: "running", text: "2 running, the rest healthy" });
  });
});
