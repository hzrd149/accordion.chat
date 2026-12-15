import { useEffect, useState, type RefObject } from "react";
import { ACTIVITY_TTL_MS, activity$, type Activity, type SignalCard } from "../services/discover-signals";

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

type Result = { key: string; value?: Activity; at: number; failed: boolean };

/**
 * The newest wrap time on a Discover card's community: `undefined` while
 * unknown. Nothing is requested until the card has been `visible` for
 * {@link ACTIVITY_DWELL_MS}, since a probe reveals interest to its relays.
 * The probe is armed again when the card is visible after its answer is
 * older than the TTL, and, while visible, after a probe that learned nothing
 * (the service holds that retry back by its backoff). The last answer stays
 * shown meanwhile.
 */
export function useCardActivity(card: SignalCard, visible: boolean): Activity | undefined {
  const key = `${card.cid}:${card.bundle.root_epoch}`;
  const [armed, setArmed] = useState<string | undefined>();
  const [result, setResult] = useState<Result | undefined>();
  const current = result?.key === key ? result : undefined;

  // Arm after the dwell, when there is no answer yet, it has aged out, or the last probe failed.
  useEffect(() => {
    if (!visible) {
      // Scrolled away: a pending retry is dropped, and coming back needs a fresh dwell.
      if (armed !== undefined) setArmed(undefined);
      return;
    }
    if (armed === key) return;
    const due = !current || current.failed || Date.now() - current.at >= ACTIVITY_TTL_MS;
    if (!due) return;
    const timer = setTimeout(() => setArmed(key), ACTIVITY_DWELL_MS);
    return () => clearTimeout(timer);
  }, [visible, armed, key, current]);

  useEffect(() => {
    if (armed !== key) return;
    let answered = false;
    const subscription = activity$(card).subscribe({
      next: (value) => {
        answered = true;
        setResult({ key, value, at: Date.now(), failed: false });
      },
      complete: () => {
        if (!answered) setResult((previous) => ({ key, value: previous?.key === key ? previous.value : undefined, at: Date.now(), failed: true }));
        setArmed(undefined);
      },
    });
    return () => subscription.unsubscribe();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed by cid:epoch, not card identity
  }, [armed, key]);

  return current?.value;
}
