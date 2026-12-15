import { useEffect, useState, type RefObject } from "react";
import { PEEK_TTL_MS, channelPeek$, type ChannelPeek, type PeekCard } from "../services/channel-peek";

/** How long a card must stay visible before its community is peeked. */
export const PEEK_DWELL_MS = 800;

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

type Result = { key: string; value?: ChannelPeek; at: number };

/**
 * A Discover card's channel peek: `undefined` while unknown. The peek starts
 * once the card has been `visible` for {@link PEEK_DWELL_MS}, since it reveals
 * interest to relays, and is armed again when the card is visible after its
 * answer (or failure) is older than {@link PEEK_TTL_MS}. Leaving view drops an
 * armed peek; a failed refresh keeps the last answer for the same key, and a
 * changed key drops it.
 */
export function useChannelPeek(card: PeekCard, visible: boolean): ChannelPeek | undefined {
  // The bundle's own control_pk, if any, so a re-resolved bundle with another one peeks again.
  const key = `${card.cid}:${card.bundle.root_epoch}:${card.bundle.control_pk ?? ""}`;
  const [armed, setArmed] = useState<string | undefined>();
  const [result, setResult] = useState<Result | undefined>();
  const current = result?.key === key ? result : undefined;

  useEffect(() => {
    if (!visible) {
      // Scrolled away: a pending peek is dropped, and coming back needs a fresh dwell.
      if (armed !== undefined) setArmed(undefined);
      return;
    }
    if (armed === key) return;
    if (current && Date.now() - current.at < PEEK_TTL_MS) return;
    const timer = setTimeout(() => setArmed(key), PEEK_DWELL_MS);
    return () => clearTimeout(timer);
  }, [visible, armed, key, current]);

  useEffect(() => {
    if (armed !== key) return;
    let answered = false;
    const subscription = channelPeek$(card).subscribe({
      next: (value) => {
        answered = true;
        setResult({ key, value, at: Date.now() });
      },
      complete: () => {
        if (!answered) {
          setResult((previous) => ({ key, value: previous?.key === key ? previous.value : undefined, at: Date.now() }));
        }
        setArmed(undefined);
      },
    });
    return () => subscription.unsubscribe();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed, not by the card's identity
  }, [armed, key]);

  return current?.value;
}
