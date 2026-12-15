import { getPublicKey, nip19 } from "nostr-tools";
import { decrypt as decryptNcryptsec, encrypt as encryptNcryptsec } from "nostr-tools/nip49";

/** Minimal account shape: applesauce-accounts `IAccount` satisfies it. */
export type KeyAccount = { type: string; pubkey: string; signer: unknown };

/**
 * Where an account's private key lives in this app. `plain` keys are held in
 * memory (nsec, hex and seed-word accounts); `encrypted` accounts store only a
 * NIP-49 ncryptsec. Extension, remote and read-only signers hold no key here.
 */
export type ExportableKey =
  | { kind: "plain"; key: Uint8Array }
  | { kind: "encrypted"; ncryptsec: string };

export const MIN_EXPORT_PASSWORD = 8;

const PLAIN_TYPES = new Set(["nsec", "seed-words"]);

/**
 * Detects the account's stored key by its serialized type and signer shape,
 * not `instanceof`, since the dependency graph holds more than one copy of the
 * signer classes. The returned key is the signer's own buffer: never mutate it.
 */
export function exportableKey(account: KeyAccount | undefined): ExportableKey | null {
  if (!account) return null;
  const signer = account.signer as { key?: unknown; ncryptsec?: unknown } | null;
  if (!signer) return null;
  if (PLAIN_TYPES.has(account.type) && signer.key instanceof Uint8Array && signer.key.length === 32)
    return { kind: "plain", key: signer.key };
  if (account.type === "ncryptsec" && typeof signer.ncryptsec === "string" && signer.ncryptsec.startsWith("ncryptsec1"))
    return { kind: "encrypted", ncryptsec: signer.ncryptsec };
  return null;
}

/** Throws unless `key` belongs to `pubkey`, so a stale signer can't export another identity. */
function assertOwner(key: Uint8Array, pubkey: string) {
  if (getPublicKey(key) !== pubkey) throw new Error("Stored key does not match this account");
}

export function encodeNsec(key: Uint8Array, pubkey: string): string {
  assertOwner(key, pubkey);
  return nip19.nsecEncode(key);
}

export function newPasswordError(password: string, confirm: string): string | null {
  if (password.length < MIN_EXPORT_PASSWORD) return `Use at least ${MIN_EXPORT_PASSWORD} characters`;
  if (password !== confirm) return "Passwords do not match";
  return null;
}

export function encryptKey(key: Uint8Array, pubkey: string, password: string): string {
  assertOwner(key, pubkey);
  return encryptNcryptsec(key, password);
}

/**
 * Decrypts a stored ncryptsec with its password into an nsec. The decrypted
 * copy is zeroed before returning. Throws a generic error on a wrong password.
 */
export function decryptToNsec(ncryptsec: string, pubkey: string, password: string): string {
  let key: Uint8Array;
  try {
    key = decryptNcryptsec(ncryptsec, password);
  } catch {
    throw new Error("Wrong password");
  }
  try {
    return encodeNsec(key, pubkey);
  } finally {
    key.fill(0);
  }
}
