/**
 * Discover's device preference: whether the user has acknowledged the Global
 * scope warning. A plain localStorage flag (a preference, not a secret), read
 * lazily so nothing touches storage before the single-tab lock; this module is
 * reached only through `boot.tsx`.
 */

export const DISCOVER_GLOBAL_ACK_KEY = "accordion:discover-global-ack";
export const DISCOVER_GLOBAL_ACK_EVENT = "accordion:discoverglobalack";

// Where a write fails (no storage, private mode, over quota) the acknowledgment lasts for this page
// only, and wins over whatever storage still reads.
let unstored: boolean | undefined;

/** Whether the Global warning has been acknowledged on this device. */
export function getDiscoverGlobalAck(): boolean {
  if (unstored !== undefined) return unstored;
  try {
    return localStorage.getItem(DISCOVER_GLOBAL_ACK_KEY) === "1";
  } catch {
    return false;
  }
}

/** Record or clear the acknowledgment and notify mounted `useDiscoverGlobalAck` hooks. */
export function setDiscoverGlobalAck(acknowledged: boolean) {
  try {
    if (acknowledged) localStorage.setItem(DISCOVER_GLOBAL_ACK_KEY, "1");
    else localStorage.removeItem(DISCOVER_GLOBAL_ACK_KEY);
    unstored = undefined;
  } catch {
    unstored = acknowledged;
  }
  window.dispatchEvent(new Event(DISCOVER_GLOBAL_ACK_EVENT));
}
