import { useEffect, useState } from "react";

/** Full-screen notice for a tab that is not the active Accordion tab. */
export function TabNotice({ onUseHere, busy: handingOver = false }: { onUseHere?: () => void; busy?: boolean }) {
  const [requested, setRequested] = useState(false);
  // Re-enable the button if the other tab never answers (e.g. an older version without hand-over).
  useEffect(() => {
    if (!requested) return;
    const timer = setTimeout(() => setRequested(false), 15_000);
    return () => clearTimeout(timer);
  }, [requested]);
  const busy = handingOver || requested;
  return (
    <main className="min-h-dvh flex flex-col items-center justify-center gap-6 p-6 bg-base-100 text-base-content">
      <h1 className="text-xl font-semibold text-center">Accordion is open in another tab</h1>
      {onUseHere && (
        <button
          className="btn btn-primary"
          disabled={busy}
          onClick={() => {
            setRequested(true);
            onUseHere();
          }}
        >
          {busy && <span className="loading loading-spinner" />}
          Use here
        </button>
      )}
    </main>
  );
}
