// Community nicknames (CORD-04 §10) as a live `member → name` map. The SDK fold
// already gates who may name whom; this applies the remaining read-time rule
// that `community.nickname()` applies to a snapshot: a member's own nickname
// names nobody while their Timeout runs. It re-evaluates on every state change
// and again at the next timeout boundary, so names return when a timeout lapses.

import { concat, defer, distinctUntilChanged, map, of, shareReplay, switchMap, timer, type Observable } from "rxjs";
import type { CommunityState, ConcordCommunity } from "@applesauce/concord";

export type Nicknames = ReadonlyMap<string, string>;
type NicknameState = Pick<CommunityState, "nicknames" | "timeouts">;

const EMPTY: Nicknames = new Map();
/** setTimeout overflows past ~24.8 days; re-check at least daily. */
const MAX_WAIT_MS = 24 * 60 * 60 * 1000;

/** The nicknames shown at `now` (Unix seconds), and the next second at which that set can change. */
export function effectiveNicknames(state: NicknameState, now: number): { names: Nicknames; next?: number } {
  if (!state.nicknames?.size) return { names: EMPTY };
  const names = new Map<string, string>();
  let next: number | undefined;
  for (const [member, nickname] of state.nicknames) {
    if (!nickname.name) continue;
    if (nickname.edition.author === member) {
      const timeout = state.timeouts?.get(member);
      if (timeout && timeout.until > now) {
        const boundary = now < timeout.from ? timeout.from : timeout.until;
        next = next === undefined ? boundary : Math.min(next, boundary);
        if (now >= timeout.from) continue;
      }
    }
    names.set(member, nickname.name);
  }
  return { names: names.size ? names : EMPTY, next };
}

export function sameNicknames(a: Nicknames, b: Nicknames): boolean {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  for (const [k, v] of a) if (b.get(k) !== v) return false;
  return true;
}

/** Live effective nicknames over a community state stream. */
export function nicknamesFromState$(state$: Observable<NicknameState>): Observable<Nicknames> {
  return state$.pipe(
    map((s) => ({ nicknames: s.nicknames, timeouts: s.timeouts })),
    distinctUntilChanged((a, b) => a.nicknames === b.nicknames && a.timeouts === b.timeouts),
    switchMap((state) => {
      const tick = (): Observable<Nicknames> => defer(() => {
        const now = Date.now() / 1000;
        const { names, next } = effectiveNicknames(state, now);
        if (next === undefined) return of(names);
        const wait = Math.min(MAX_WAIT_MS, Math.max(0, Math.ceil((next - now) * 1000)));
        return concat(of(names), timer(wait).pipe(switchMap(tick)));
      });
      return tick();
    }),
    distinctUntilChanged(sameNicknames),
  );
}

const cache = new WeakMap<ConcordCommunity, Observable<Nicknames>>();

/** A community's live effective nicknames, shared by every subscriber. */
export function communityNicknames$(community: ConcordCommunity): Observable<Nicknames> {
  let names$ = cache.get(community);
  if (!names$) {
    names$ = nicknamesFromState$(community.state$).pipe(shareReplay({ bufferSize: 1, refCount: true }));
    cache.set(community, names$);
  }
  return names$;
}
