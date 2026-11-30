import { describe, expect, it } from "vitest";
import { debugReport, diagnosticsSnapshot, errorText, toClipboard } from "../src/helpers/community-debug-report";

const SECRET = "ab".repeat(32);

describe("community debug report", () => {
  it("replaces secret material fields with fingerprints", () => {
    const out = debugReport("cid", {
      raw_material: { community_root: SECRET, control_root: SECRET, channels: [{ id: "c1", key: SECRET, held: [{ epoch: 0, key: SECRET }] }] },
      invite: { token: SECRET, signer_sk: SECRET },
      bytes: new Uint8Array(32),
    });
    expect(out).not.toContain(SECRET);
    expect(out).toContain("fp:");
    expect(out).toContain("<32 bytes>");
    expect(JSON.parse(out).community_id).toBe("cid");
  });

  it("keeps current operation status grouped by its owner", () => {
    const log = diagnosticsSnapshot("cid", [
      { owner: "ingestion", status: { state: "error", plane: "control", scope_id: "chan1" } },
    ]);
    const out = JSON.parse(toClipboard(log));
    expect(out[0]).toMatchObject({ owner: "ingestion", status: { state: "error", scope_id: "chan1", plane: "control" } });
  });

  it("formats unknown errors", () => {
    expect(errorText(undefined)).toBeUndefined();
    expect(errorText("x")).toBe("x");
    expect(errorText({ code: 1 })).toContain('"code": 1');
  });
});
