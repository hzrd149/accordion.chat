import { BehaviorSubject } from "rxjs";

export type CryptoImplementation = "wasm" | "javascript";
export type CryptoStatus = "loading" | "wasm" | "javascript" | "fallback";
const KEY = "accordion:cryptoImplementation";

function loadImplementation(): CryptoImplementation {
  try {
    if (localStorage.getItem(KEY) === "javascript") return "javascript";
  } catch { /* Storage may be unavailable. */ }
  return "wasm";
}

export const cryptoImplementation$ = new BehaviorSubject<CryptoImplementation>(loadImplementation());
export const cryptoStatus$ = new BehaviorSubject<CryptoStatus>("javascript");

export function setCryptoImplementation(implementation: CryptoImplementation) {
  try {
    localStorage.setItem(KEY, implementation);
  } catch { /* Keep the in-memory preference when storage is unavailable. */ }
  cryptoImplementation$.next(implementation);
}
