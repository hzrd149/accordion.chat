// Adapts the app's Blossom upload to the `ConcordUploader` interface. Concord
// encrypts every attachment and community image itself and resolves where it
// goes (the community's media servers, else the user's kind 10063 list); the
// uploader only stores the ciphertext it is handed and returns its URL.

import type { ISigner } from "applesauce-signers";
import type { Media } from "@applesauce/concord";
import { DEFAULT_BLOSSOM_SERVERS, uploadBlob } from "./blossom";

/**
 * Build a ConcordUploader over the app's Blossom pipeline.
 *
 * @param signer the logged-in user's signer (signs the kind-24242 upload auth)
 */
export function createConcordUploader(signer: ISigner): Media.ConcordUploader {
  return {
    async upload(blob, { targets, signal }) {
      // App defaults only when neither the community nor the user names a server.
      const servers = targets.source === "none" ? DEFAULT_BLOSSOM_SERVERS : targets.servers;
      return { url: await uploadBlob(blob, servers, signer, signal) };
    },
  };
}
