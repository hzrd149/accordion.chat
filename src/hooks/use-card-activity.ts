import { useEffect, useState, type RefObject } from "react";
import { use$ } from "applesauce-react/hooks";
import { activity$, type Activity, type SignalCard } from "../services/discover-signals";

/** How long a card must stay visible before its community's relays are probed. */
export const ACTIVITY_DWELL_MS = 800;

/** Whether `ref`'s element is in the viewport. False without IntersectionObserver. */
export function useInView(ref: RefObject<Element | null>): boolean {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const element = ref.current;
    if (!element || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver((entries) => {
      const entry = entries[entries.length - 1];
      if (entry) setVisible(entry.isIntersecting);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref]);
  return visible;
}

/**
 * The newest wrap time on a Discover card's community: `undefined` while
 * unknown. Nothing is requested until the card has been `visible` for
 * {@link ACTIVITY_DWELL_MS}, since a probe reveals interest to its relays.
 */
export function useCardActivity(card: SignalCard, visible: boolean): Activity | undefined {
  const key = `${card.cid}:${card.bundle.root_epoch}`;
  const [armed, setArmed] = useState<string | undefined>();
  useEffect(() => {
    if (!visible || armed === key) return;
    const timer = setTimeout(() => setArmed(key), ACTIVITY_DWELL_MS);
    return () => clearTimeout(timer);
  }, [visible, armed, key]);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed by cid:epoch, not card identity
  return use$(() => (armed === key ? activity$(card) : undefined), [armed, key]);
}
