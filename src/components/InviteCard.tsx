// An inline card for a Concord invite link in a message. This module stays light:
// the card body (`InviteCardView`), which reaches the Concord client, the relay
// pool and the preview services, loads only once a card scrolls into view, so
// rendering message text never pulls those in eagerly.
import { Suspense, lazy, useEffect, useRef, useState } from "react";

export const INVITE_CARD_FRAME =
  "my-1 w-full max-w-[min(420px,100%)] rounded-box border border-base-300 bg-base-200 p-3 whitespace-normal text-base-content";

/** A pre-join community icon: its initials on a gradient (pre-join images are never fetched). */
export function CommunityInitials({ name }: { name: string }) {
  return (
    <div className="size-12 shrink-0 rounded-2xl bg-gradient-to-br from-primary/25 to-base-300 flex items-center justify-center font-bold text-lg" aria-hidden="true">
      {[...name].slice(0, 2).join("").toUpperCase()}
    </div>
  );
}

const InviteCardView = lazy(() => import("./InviteCardView"));

/** True once `ref` has been on screen (immediately where IntersectionObserver is missing). */
function useSeen(ref: React.RefObject<HTMLElement | null>): boolean {
  const [seen, setSeen] = useState(() => typeof IntersectionObserver === "undefined");
  useEffect(() => {
    const element = ref.current;
    if (seen || !element) return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) setSeen(true);
    }, { rootMargin: "200px" });
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref, seen]);
  return seen;
}

export function InviteCardSkeleton({ cardRef }: { cardRef?: React.Ref<HTMLDivElement> }) {
  return (
    <div ref={cardRef} className={INVITE_CARD_FRAME} aria-busy="true" data-message-pending data-invite-card>
      <div className="flex items-center gap-3">
        <div className="skeleton size-12 shrink-0 rounded-2xl" />
        <div className="flex-1 space-y-2">
          <div className="skeleton h-4 w-2/3" />
          <div className="skeleton h-3 w-1/3" />
        </div>
      </div>
    </div>
  );
}

export function InviteCard({ link }: { link: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const seen = useSeen(ref);
  if (!seen) return <InviteCardSkeleton cardRef={ref} />;
  return (
    <Suspense fallback={<InviteCardSkeleton />}>
      <InviteCardView link={link} />
    </Suspense>
  );
}
