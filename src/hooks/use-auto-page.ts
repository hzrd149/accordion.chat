import { useEffect, useRef, useState } from "react";

/** Automatic `loadOlder()` steps a search query may take before paging waits for a new query. */
export const SEARCH_PAGE_STEPS = 2;

/**
 * Infinite scroll for a feed: attach `sentinel` after the list and `scroller`
 * to its scroll container. A visible sentinel calls `loadOlder` once per
 * arming; it re-arms whenever `rearm` changes (the feed grew or shrank), so a
 * sentinel that stays visible keeps paging. Never armed while `loading` or
 * `exhausted`. While `query` is non-empty paging stops after
 * {@link SEARCH_PAGE_STEPS} steps for that query, so a search with no matches
 * cannot walk the whole history.
 */
export function useAutoPage({ loadOlder, loading, exhausted, query, rearm }: {
  loadOlder: () => void;
  loading: boolean;
  exhausted: boolean;
  query: string;
  rearm: unknown;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const sentinel = useRef<HTMLDivElement>(null);
  const [searchSteps, setSearchSteps] = useState({ query, steps: 0 });
  const steps = searchSteps.query === query ? searchSteps.steps : 0;
  const capped = query !== "" && steps >= SEARCH_PAGE_STEPS;

  useEffect(() => {
    const target = sentinel.current;
    if (!target || loading || exhausted || capped || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      observer.disconnect();
      if (query) setSearchSteps((previous) => ({ query, steps: (previous.query === query ? previous.steps : 0) + 1 }));
      loadOlder();
    }, { root: scroller.current, rootMargin: "600px" });
    observer.observe(target);
    return () => observer.disconnect();
  }, [loadOlder, loading, exhausted, capped, query, rearm]);

  return { scroller, sentinel };
}
