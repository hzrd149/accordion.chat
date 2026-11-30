/**
 * The channel last opened in each community, so switching communities from the
 * rail returns to where you were instead of the community's first channel.
 *
 * Local-only device state, keyed per account like read-state.ts: one account's
 * navigation must not leak into another's. No change event is needed because
 * readers only consult it at navigation time.
 */

function keyFor(pubkey: string): string {
  return `accordion:last-channel:${pubkey}`;
}

/** cid → last opened channel id. */
type LastChannels = Record<string, string>;

function read(pubkey: string): LastChannels {
  if (!pubkey) return {};
  try {
    const raw = localStorage.getItem(keyFor(pubkey));
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as LastChannels) : {};
  } catch {
    return {};
  }
}

/** The channel last opened in a community, if any. */
export function getLastChannel(pubkey: string, cid: string): string | undefined {
  const value = read(pubkey)[cid];
  return typeof value === "string" ? value : undefined;
}

/** Remember the channel currently open in a community. */
export function setLastChannel(pubkey: string, cid: string, channelId: string) {
  if (!pubkey) return;
  const state = read(pubkey);
  if (state[cid] === channelId) return;
  state[cid] = channelId;
  try {
    localStorage.setItem(keyFor(pubkey), JSON.stringify(state));
  } catch {
    /* ignore persistence failures */
  }
}
