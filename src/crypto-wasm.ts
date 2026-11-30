// Select supported Nostr WASM operations independently of signature-check policy.
// Concord retains Noble for unsupported primitives and WebCrypto for media.

import { initNostrWasm } from "nostr-wasm";
import {
  setNostrWasm, verifyEvent as wasmVerifyEvent,
  finalizeEvent, generateSecretKey, getPublicKey,
} from "nostr-tools/wasm";
import { createCryptoBackend, setCryptoBackend, type CryptoBackend } from "@applesauce/concord/helpers";
import { setVerifyWrappedEventMethod, verifiedSymbol, type VerifyEventMethod } from "applesauce-core/helpers";
import type { EventStore } from "applesauce-core";
import { OptimisticEventVerifier } from "applesauce-core/event-store";
import { verifyEvent as jsVerifyEvent } from "nostr-tools/pure";
import { signatureVerificationMode$ } from "./services/signature-verification";
import { cryptoImplementation$, cryptoStatus$ } from "./services/crypto";

type Verifier = NonNullable<EventStore["verifyEvent"]>;
type MemoEvent = Parameters<Verifier>[0] & { [verifiedSymbol]?: boolean };

/**
 * nostr-wasm's verifier, memoized like nostr-tools' pure verifier.
 *
 * `nostr-tools/wasm` never reads a cached result and marks events with its own
 * private symbol, so without this every repeated check of the same object (e.g.
 * applesauce-common's "cheap to repeat" seal verification) re-runs the Schnorr
 * check. Reading/writing applesauce-core's `verifiedSymbol` restores the cache
 * the default verifier provides. The optimistic verifier passes a fresh object,
 * so a cached mark can never bypass one of its sampled checks.
 */
export function verifyEventWasm(event: Parameters<Verifier>[0]): boolean {
  const memo = event as MemoEvent;
  const cached = memo[verifiedSymbol];
  if (typeof cached === "boolean") return cached;
  const valid = wasmVerifyEvent(event);
  Object.defineProperty(memo, verifiedSymbol, { value: valid, configurable: true, writable: true });
  return valid;
}

/** Install once for the lifetime of the application's shared EventStore. */
export function initializeCrypto(eventStore: EventStore): Promise<void> {
  const javascriptBackend = createCryptoBackend();
  let verify: Verifier = jsVerifyEvent;
  let wasmBackend: CryptoBackend | undefined;
  let initialization: Promise<void> | undefined;
  let failed = false;
  const optimistic = new OptimisticEventVerifier({
    verifyEvent: (event) => verify(event),
    storage: {
      getItem: (key) => {
        try { return localStorage.getItem(key); } catch { return null; }
      },
      setItem: (key, value) => {
        try { localStorage.setItem(key, value); } catch { /* Optional trust persistence. */ }
      },
    },
  });
  const apply = () => {
    const mode = signatureVerificationMode$.value;
    const selected = mode === "none" ? () => true
      : mode === "optimistic" ? optimistic.verifyEvent : verify;
    eventStore.verifyEvent = selected;
    setVerifyWrappedEventMethod(selected as VerifyEventMethod);
    // Policy affects inbound verification only, never signing or derivation.
    const backend = cryptoImplementation$.value === "wasm" && wasmBackend
      ? wasmBackend : javascriptBackend;
    setCryptoBackend(createCryptoBackend({
      ...backend,
      verifyEvent: selected,
      verifyWrappedEvent: selected,
    }));
  };
  signatureVerificationMode$.subscribe(apply);
  const selectBackend = () => {
    const wantsWasm = cryptoImplementation$.value === "wasm";
    verify = wantsWasm && wasmBackend ? verifyEventWasm : jsVerifyEvent;
    cryptoStatus$.next(!wantsWasm ? "javascript" : wasmBackend ? "wasm" : failed ? "fallback" : "loading");
    apply();
    if (wantsWasm && !initialization) {
      initialization = initNostrWasm().then((wasm) => {
        setNostrWasm(wasm);
        wasmBackend = createCryptoBackend({
          generateSecretKey, getPublicKey, finalizeEvent,
          verifyEvent: verifyEventWasm,
          verifyWrappedEvent: verifyEventWasm,
        });
      }).catch((err: unknown) => {
        failed = true;
        console.warn("[concord] nostr-wasm init failed; using JavaScript crypto", err);
      }).then(selectBackend);
    }
  };
  cryptoImplementation$.subscribe(selectBackend);
  return initialization ?? Promise.resolve();
}
