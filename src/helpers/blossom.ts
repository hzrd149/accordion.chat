// Blossom blob upload, on top of `blossom-client-sdk`.
//
// Concord hands the uploader only *ciphertext* blobs, so a media server never
// sees plaintext. The SDK handles the BUD-02/BUD-04 dance (upload to the first
// server, mirror to the rest, preflight HEAD checks); Concord supplies the
// server list and we sign a kind-24242 auth event with the user's own key.

import { Actions, createUploadAuth, type Signer as BlossomSigner } from "blossom-client-sdk";
import type { ISigner } from "applesauce-signers";

/**
 * Last-resort Blossom servers, used only when neither the community nor the
 * user has defined one. Order follows BUD-03's "most trusted first" convention.
 */
export const DEFAULT_BLOSSOM_SERVERS = ["https://blossom.primal.net/", "https://blossom.band/"];

/**
 * Upload ciphertext bytes to the given Blossom servers, returning the blob's
 * URL from the first server that accepted it. Throws if every server rejects.
 */
export async function uploadBlob(blob: Blob, servers: string[], signer: ISigner, signal?: AbortSignal): Promise<string> {
  // Adapt our Concord Signer to the SDK's `(draft) => SignedEvent` shape, and
  // sign a fresh upload auth per (server, blob-hash) request.
  const sign: BlossomSigner = (draft) => signer.signEvent(draft);

  const results = await Actions.multiServerUpload(servers, blob, {
    signal,
    onAuth: (_server, sha256, authType) =>
      createUploadAuth(sign, sha256, { message: "Upload encrypted media", type: authType }),
  });

  const descriptor = [...results.values()][0];
  if (!descriptor?.url) throw new Error("upload failed on all servers");
  return descriptor.url;
}
