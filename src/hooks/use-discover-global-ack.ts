import { useEffect, useState } from "react";
import { DISCOVER_GLOBAL_ACK_EVENT, getDiscoverGlobalAck } from "../services/discover-prefs";

/** The Discover Global-warning acknowledgment; re-renders when it changes anywhere in the app. */
export function useDiscoverGlobalAck(): boolean {
  const [acknowledged, setAcknowledged] = useState<boolean>(getDiscoverGlobalAck);
  useEffect(() => {
    const onChange = () => setAcknowledged(getDiscoverGlobalAck());
    window.addEventListener(DISCOVER_GLOBAL_ACK_EVENT, onChange);
    return () => window.removeEventListener(DISCOVER_GLOBAL_ACK_EVENT, onChange);
  }, []);
  return acknowledged;
}
