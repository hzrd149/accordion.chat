import { useEffect, useState, type RefObject } from "react";
import type { Observable } from "rxjs";
import { ACTIVITY_TTL_MS, activity$, activityKey, type Activity, type SignalCard } from "../services/discover-signals";
import { PEEK_TTL_MS, channelPeek$, type ChannelPeek, type PeekCard } from "../services/channel-peek";

/** How long a card must stay visible before its community's relays are probed. */
export const ACTIVITY_DWELL_MS = 800;

/** One observer for every watched element; each element maps to its own callback. */
let sharedObserver: IntersectionObserver | undefined;
const inViewCallbacks = new WeakMap<Element, (visible: boolean) => void>();

function observer(): IntersectionObserver {
  sharedObserver ??= new IntersectionObserver((entries) => {
    // Entries arrive oldest first, so the last one per element wins.
    for (const entry of entries) inViewCallbacks.get(entry.target)?.(entry.isIntersecting);
  });
  return sharedObserver;
}

/** Whether `ref`'s element is in the viewport. False without IntersectionObserver. */
export function useInView(ref: RefObject<Element | null>): boolean {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const element = ref.current;
    if (!element || typeof IntersectionObserver === "undefined") return;
    const shared = observer();
    inViewCallbacks.set(element, setVisible);
    shared.observe(element);
    return () => {
      shared.unobserve(element);
      inViewCallbacks.delete(element);
    };
  }, [ref]);
  return visible;
}

/** Test seam: forget the shared observer so a stubbed IntersectionObserver is picked up. */
export function resetInViewObserver() {
  sharedObserver?.disconnect();
  sharedObserver = undefined;
}

type Result<T> = { key: string; value?: T; at: number; failed: boolean };

/**
 * Whether `previous`'s answer may stand for `key`'s: it is the same probe, or
 * `base`, the probe every key of the card refines (a refined probe asks the
 * same addresses and more, so the base answer is a lower bound).
 */
function carries<T>(previous: Result<T> | undefined, key: string, base: string): previous is Result<T> {
  return previous !== undefined && (previous.key === key || previous.key === base);
}

/**
 * Subscribe to a one-shot probe once the card has been `visible` for
 * {@link ACTIVITY_DWELL_MS}, since a probe reveals interest to relays. The
 * probe is armed again when the card is visible after its answer is older
 * than `ttlMs`; with `retryFailed`, also while visible after a probe that
 * learned nothing (the service must hold such retries back by a backoff),
 * else a failure waits out the TTL like an answer. Leaving view drops an
 * armed probe. While `key` refines `base`, the base answer stays shown until
 * the refined one arrives, and through its failure; any other answer is
 * dropped when the key changes.
 */
function useVisibleProbe<T>(
  key: string,
  base: string,
  visible: boolean,
  ttlMs: number,
  retryFailed: boolean,
  open: () => Observable<T>,
): T | undefined {
  const [armed, setArmed] = useState<string | undefined>();
  const [result, setResult] = useState<Result<T> | undefined>();
  const current = result?.key === key ? result : undefined;

  useEffect(() => {
    if (!visible) {
      // Scrolled away: a pending retry is dropped, and coming back needs a fresh dwell.
      if (armed !== undefined) setArmed(undefined);
      return;
    }
    if (armed === key) return;
    const due = !current || (retryFailed && current.failed) || Date.now() - current.at >= ttlMs;
    if (!due) return;
    const timer = setTimeout(() => setArmed(key), ACTIVITY_DWELL_MS);
    return () => clearTimeout(timer);
  }, [visible, armed, key, current, ttlMs, retryFailed]);

  useEffect(() => {
    if (armed !== key) return;
    let answered = false;
    const subscription = open().subscribe({
      next: (value) => {
        answered = true;
        setResult({ key, value, at: Date.now(), failed: false });
      },
      complete: () => {
        if (!answered) {
          setResult((previous) => ({
            key, value: carries(previous, key, base) ? previous.value : undefined, at: Date.now(), failed: true,
          }));
        }
        setArmed(undefined);
      },
    });
    return () => subscription.unsubscribe();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed, not by the opener's identity
  }, [armed, key]);

  return carries(result, key, base) ? result.value : undefined;
}

/**
 * The newest wrap time on a Discover card's community: `undefined` while
 * unknown, and only a hint (see services/discover-signals.ts). With
 * `publicIds` (from the channel peek) the probe covers the public channels
 * too; the bundle-only answer stays shown until that one arrives.
 */
export function useCardActivity(card: SignalCard, visible: boolean, publicIds?: readonly string[]): Activity | undefined {
  return useVisibleProbe(activityKey(card, publicIds), activityKey(card), visible, ACTIVITY_TTL_MS, true, () => activity$(card, publicIds));
}

/** A Discover card's channel peek: `undefined` while unknown. */
export function useChannelPeek(card: PeekCard, visible: boolean): ChannelPeek | undefined {
  // The bundle's own control_pk, if any, so a re-resolved bundle with another one peeks again.
  const key = `${card.cid}:${card.bundle.root_epoch}:${card.bundle.control_pk ?? ""}`;
  return useVisibleProbe(key, key, visible, PEEK_TTL_MS, false, () => channelPeek$(card));
}

/** A Discover card's signals: its channel peek, and activity refined by the peek's public channels. */
export function useCardSignals(card: PeekCard, visible: boolean): { activity?: Activity; channels?: number } {
  const peek = useChannelPeek(card, visible);
  const activity = useCardActivity(card, visible, peek?.publicIds);
  return { activity, channels: peek?.count };
}
