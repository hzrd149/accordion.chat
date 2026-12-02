import { describe, expect, it } from "vitest";
import type { DecodedEvent, Rumor } from "@applesauce/concord";
import { auditTransition, type EpochFold, type EpochHead } from "./compaction-audit";

let n = 0;
function rumor(vsk: string, eid: string, ev: number, created_at: number, content: object = { name: eid }): Rumor {
  return {
    id: `r${++n}`,
    pubkey: "owner",
    kind: 3308,
    created_at,
    content: JSON.stringify(content),
    tags: [["vsk", vsk], ["eid", eid], ["ev", String(ev)]],
  } as Rumor;
}

const decoded = (r: Rumor): DecodedEvent => ({ rumor: r, author: r.pubkey, wrapId: `w-${r.id}`, sealKind: 20014, ms: r.created_at * 1000 });

function fold(epoch: number, rumors: Rumor[], heads: Rumor[], extra: Partial<EpochFold> = {}): EpochFold {
  const map = new Map<string, EpochHead>();
  for (const h of heads) map.set(h.tags.find((t) => t[0] === "eid")![1], { rumor: h, verified: true, removal: false });
  return { epoch, events: rumors.map(decoded), heads: map, suspended: new Set(), pending: [], incomplete: false, ...extra };
}

const byEid = (t: ReturnType<typeof auditTransition>) => Object.fromEntries(t.entities.map((e) => [e.eid, e]));

describe("auditTransition", () => {
  it("classifies carried, advanced, new and missing entities", () => {
    const meta = rumor("0", "meta", 1, 100);
    const general = rumor("2", "general", 1, 110);
    const topic1 = rumor("2", "topic", 1, 120);
    const topic2 = rumor("2", "topic", 2, 300);
    const fresh = rumor("2", "fresh", 1, 310);
    const prev = fold(2, [meta, general, topic1], [meta, general, topic1], { retiredAt: 200 });
    const next = fold(3, [meta, topic1, topic2, fresh], [meta, topic2, fresh]);
    const t = auditTransition(prev, next);
    const e = byEid(t);
    expect(e.meta.status).toBe("carried");
    expect(e.topic.status).toBe("advanced");
    expect(e.fresh.status).toBe("new");
    expect(e.general.status).toBe("missing");
    expect(e.general.problem).toBe(true);
    expect(e.general.reason).toContain("did not carry head v1");
    expect(t.entities[0].eid).toBe("general");
    expect(t.problems).toBe(1);
    expect(t.counts).toEqual({ prev: 3, next: 4, carried: 2, lateWrites: 0 });
  });

  it("blames a head written to the old epoch after it retired", () => {
    const old = rumor("2", "general", 1, 100);
    const late = rumor("2", "general", 2, 500);
    const t = auditTransition(fold(2, [old, late], [late], { retiredAt: 400 }), fold(3, [old], [old]));
    const e = byEid(t).general;
    expect(e.status).toBe("stale");
    expect(e.lateWrites.map((r) => r.id)).toEqual([late.id]);
    expect(e.reason).toContain("after that epoch retired");
    expect(t.counts.lateWrites).toBe(1);
  });

  it("explains entities the previous fold never verified and carried heads the next fold rejects", () => {
    const orphan = rumor("11", "pins", 1, 100, { entries: [] });
    const role = rumor("1", "role", 1, 100);
    const prev = fold(2, [orphan, role], [role], { pending: [{ eid: "pins", reason: "chain-gap" }] });
    const next = fold(3, [role], [], { suspended: new Set(["role"]) });
    const e = byEid(auditTransition(prev, next));
    expect(e.pins.status).toBe("unverified-before");
    expect(e.pins.reason).toContain("chain-gap");
    expect(e.role.status).toBe("rejected");
    expect(e.role.reason).toContain("suspended");
  });

  it("treats a deleted entity that was not carried as retired", () => {
    const gone = rumor("2", "gone", 2, 100, { deleted: true });
    const e = byEid(auditTransition(fold(2, [gone], [gone]), fold(3, [], [])));
    expect(e.gone.status).toBe("retired");
    expect(e.gone.problem).toBe(false);
  });
});
