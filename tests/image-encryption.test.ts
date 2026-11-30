import { expect, it } from "vitest";
import { createCryptoBackend } from "@applesauce/concord/helpers";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { encryptImageBlob } from "../src/helpers/image";

it("encrypts uploads with native AES-GCM and a compatible asynchronous plaintext digest", async () => {
  const plaintext = new TextEncoder().encode("private upload bytes");
  const result = await encryptImageBlob(new Blob([plaintext]));
  expect(result.hash).toBe(bytesToHex(sha256(plaintext)));
  expect(result.ciphertext).not.toEqual(plaintext);
  const decrypted = await createCryptoBackend().decryptAesGcm(
    result.ciphertext, hexToBytes(result.key), hexToBytes(result.nonce),
  );
  expect(decrypted).toEqual(plaintext);
});
