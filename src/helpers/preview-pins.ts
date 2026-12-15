/** A community preview the user pinned: just enough to re-resolve its invite. */
export interface PreviewPin {
  cid: string;
  /** The invite link. It carries the community's unlock token, so it is stored device-encrypted only. */
  link: string;
  /** Display hint for the rail before the preview reopens. */
  name: string;
  pinnedAt: number;
}

/** Key in the account's device-encrypted Concord storage. */
export const PREVIEW_PINS_KEY = "accordion:preview-pins:v1";

function isPin(value: unknown): value is PreviewPin {
  if (!value || typeof value !== "object") return false;
  const pin = value as Record<string, unknown>;
  return typeof pin.cid === "string" && pin.cid.length > 0 &&
    typeof pin.link === "string" && pin.link.length > 0 &&
    typeof pin.name === "string" &&
    typeof pin.pinnedAt === "number" && Number.isFinite(pin.pinnedAt);
}

/** Reads stored pins, skipping malformed entries and duplicate community ids. */
export function parsePreviewPins(stored: string | null | undefined): PreviewPin[] {
  if (!stored) return [];
  let value: unknown;
  try { value = JSON.parse(stored); } catch { return []; }
  if (!Array.isArray(value)) return [];
  const pins = new Map<string, PreviewPin>();
  for (const entry of value) {
    if (isPin(entry) && !pins.has(entry.cid)) {
      pins.set(entry.cid, { cid: entry.cid, link: entry.link, name: entry.name, pinnedAt: entry.pinnedAt });
    }
  }
  return sortPreviewPins(pins.values());
}

/** Oldest pin first, so the rail order stays put. */
export function sortPreviewPins(pins: Iterable<PreviewPin>): PreviewPin[] {
  return [...pins].sort((a, b) => a.pinnedAt - b.pinnedAt || a.cid.localeCompare(b.cid));
}

export function serializePreviewPins(pins: Iterable<PreviewPin>): string {
  return JSON.stringify(sortPreviewPins(pins).map(({ cid, link, name, pinnedAt }) => ({ cid, link, name, pinnedAt })));
}
