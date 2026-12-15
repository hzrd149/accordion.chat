import { describe, expect, it } from "vitest";
import { generateSecretKey, getPublicKey, nip19 } from "nostr-tools";
import { decrypt, encrypt } from "nostr-tools/nip49";
import { decryptToNsec, encodeNsec, encryptKey, exportableKey, newPasswordError } from "./key-export";

const key = generateSecretKey();
const pubkey = getPublicKey(key);

describe("exportableKey", () => {
  it("exposes in-memory keys of nsec and seed-word accounts", () => {
    expect(exportableKey({ type: "nsec", pubkey, signer: { key } })).toEqual({ kind: "plain", key });
    expect(exportableKey({ type: "seed-words", pubkey, signer: { key } })).toEqual({ kind: "plain", key });
  });

  it("exposes the stored ncryptsec of password accounts", () => {
    const ncryptsec = encrypt(key, "password1", 1);
    expect(exportableKey({ type: "ncryptsec", pubkey, signer: { ncryptsec, key: null } }))
      .toEqual({ kind: "encrypted", ncryptsec });
  });

  it("refuses accounts that hold no key", () => {
    for (const type of ["extension", "nostr-connect", "readonly", "amber-clipboard", "android-native", "serial-port"])
      expect(exportableKey({ type, pubkey, signer: { key } })).toBeNull();
    expect(exportableKey({ type: "nsec", pubkey, signer: {} })).toBeNull();
    expect(exportableKey({ type: "ncryptsec", pubkey, signer: {} })).toBeNull();
    expect(exportableKey(undefined)).toBeNull();
  });
});

describe("encoding", () => {
  it("encodes an nsec only for the owning pubkey", () => {
    expect(nip19.decode(encodeNsec(key, pubkey))).toEqual({ type: "nsec", data: key });
    expect(() => encodeNsec(key, getPublicKey(generateSecretKey()))).toThrow();
  });

  it("encrypts a key that decrypts with the same password", () => {
    const ncryptsec = encryptKey(key, pubkey, "password1");
    expect(ncryptsec.startsWith("ncryptsec1")).toBe(true);
    expect(decrypt(ncryptsec, "password1")).toEqual(key);
  });

  it("decrypts a stored ncryptsec to an nsec and rejects a wrong password", () => {
    const ncryptsec = encrypt(key, "password1", 1);
    expect(decryptToNsec(ncryptsec, pubkey, "password1")).toBe(nip19.nsecEncode(key));
    expect(() => decryptToNsec(ncryptsec, pubkey, "wrong-pass")).toThrow("Wrong password");
  });

  it("validates new passwords", () => {
    expect(newPasswordError("short", "short")).toMatch(/at least/);
    expect(newPasswordError("password1", "password2")).toMatch(/match/);
    expect(newPasswordError("password1", "password1")).toBeNull();
  });
});
