import { Media, type ConcordClient, type ConcordMediaTransport } from "@applesauce/concord";
import type { NetworkPolicy } from "@applesauce/concord/helpers";

/** Download ciphertext from any http(s) origin the network policy allows; Concord verifies and decrypts it.
 * Attachments name arbitrary servers, so each URL's own origin is the SDK fetch transport's allowlist.
 * Pass the client's `networkPolicy`, if it sets one. */
export function createMediaTransport(networkPolicy?: NetworkPolicy): ConcordMediaTransport {
  return async (value, options) => {
    let origin: string;
    try {
      origin = new URL(value).origin;
    } catch {
      throw new Error("Invalid media URL");
    }
    return Media.createFetchMediaTransport({ allowedOrigins: [origin], networkPolicy })(value, options);
  };
}

type URLScope = ReturnType<typeof createMediaURLScope>;
const scopes = new Set<{ account: string; community: string; scope: URLScope }>();

/** One rendering owner's plaintext URLs. Late results cannot outlive that owner. */
export function createMediaURLScope(account: string, community: string, onRetire?: () => void) {
  const controller = new AbortController();
  const urls = new Set<string>();
  const scope = {
    signal: controller.signal,
    create(blob: Blob): string | null {
      if (controller.signal.aborted) return null;
      const url = URL.createObjectURL(blob);
      urls.add(url);
      return url;
    },
    dispose() {
      if (controller.signal.aborted) return;
      controller.abort();
      for (const url of urls) URL.revokeObjectURL(url);
      urls.clear();
      scopes.delete(record);
      onRetire?.();
    },
  };
  const record = { account, community, scope };
  scopes.add(record);
  return scope;
}

export function revokeAccountMedia(account: string) {
  for (const entry of scopes) if (entry.account === account) entry.scope.dispose();
}

/** Leaving a community retires rendering URLs even if a view still holds its old handle. */
export function attachMediaGc(client: ConcordClient, account: string) {
  const subscription = client.communities$.subscribe((communities) => {
    const ids = new Set(communities.map((community) => community.material.community_id));
    for (const entry of scopes) {
      if (entry.account === account && !ids.has(entry.community)) entry.scope.dispose();
    }
  });
  return () => { subscription.unsubscribe(); revokeAccountMedia(account); };
}

/** The old cache contained unscoped, unverified-on-read plaintext. Never import it. */
export async function retireLegacyImageCache(storage: Pick<CacheStorage, "delete"> | undefined = globalThis.caches) {
  if (storage) await storage.delete("concord-images");
}
