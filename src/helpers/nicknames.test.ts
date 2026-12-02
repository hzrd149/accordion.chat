import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BehaviorSubject } from "rxjs";
import { effectiveNicknames, nicknamesFromState$, type Nicknames } from "./nicknames";

const nick = (member: string, name: string, author = member) => [member, { member, name, edition: { author } }] as const;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const state = (nicks: ReturnType<typeof nick>[], timeouts: [string, { from: number; until: number }][] = []): any => ({
  nicknames: new Map(nicks),
  timeouts: new Map(timeouts),
});

describe("effectiveNicknames", () => {
  it("drops cleared names", () => {
    const { names } = effectiveNicknames(state([nick("a", "Ann"), nick("b", "")]), 100);
    expect([...names]).toEqual([["a", "Ann"]]);
  });

  it("hides an own nickname during an active timeout and reports when it returns", () => {
    const s = state([nick("a", "Ann")], [["a", { from: 50, until: 150 }]]);
    expect(effectiveNicknames(s, 100)).toEqual({ names: new Map(), next: 150 });
    expect(effectiveNicknames(s, 150).names.get("a")).toBe("Ann");
    const before = effectiveNicknames(s, 10);
    expect(before.names.get("a")).toBe("Ann");
    expect(before.next).toBe(50);
  });

  it("keeps a moderator-set nickname during a timeout", () => {
    const s = state([nick("a", "Ann", "mod")], [["a", { from: 50, until: 150 }]]);
    expect(effectiveNicknames(s, 100)).toEqual({ names: new Map([["a", "Ann"]]), next: undefined });
  });
});

describe("nicknamesFromState$", () => {
  beforeEach(() => vi.useFakeTimers({ now: 100_000 }));
  afterEach(() => vi.useRealTimers());

  it("re-emits when a timeout lapses and not for equal maps", () => {
    const state$ = new BehaviorSubject(state([nick("a", "Ann")], [["a", { from: 50, until: 110 }]]));
    const seen: Nicknames[] = [];
    const sub = nicknamesFromState$(state$).subscribe((n) => seen.push(n));
    expect(seen.map((n) => n.get("a"))).toEqual([undefined]);
    state$.next(state([nick("a", "Ann")], [["a", { from: 50, until: 110 }]]));
    expect(seen).toHaveLength(1);
    vi.advanceTimersByTime(10_000);
    expect(seen.map((n) => n.get("a"))).toEqual([undefined, "Ann"]);
    sub.unsubscribe();
  });
});
