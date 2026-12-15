import { useEffect, useState } from "react";
import type { KeyboardEvent } from "react";
import { Copy, Eye, EyeOff, KeyRound } from "lucide-react";
import { useActiveAccount } from "applesauce-react/hooks";
import { Modal } from "./modals";
import { toastError, toastSuccess } from "../services/toasts";
import { decryptToNsec, encodeNsec, encryptKey, exportableKey, newPasswordError } from "../helpers/key-export";

type Format = "nsec" | "ncryptsec";

/** Profile settings row: shown only when the active account's key is stored in this app. */
export function KeyExportSection() {
  const account = useActiveAccount();
  const [open, setOpen] = useState(false);
  if (!exportableKey(account)) return null;
  return (
    <div className="mt-8 pt-6 border-t border-base-300">
      <h3 className="text-lg font-semibold mb-3">Private key</h3>
      <button className="btn btn-outline" onClick={() => setOpen(true)}>
        <KeyRound size={16} /> Export key
      </button>
      {open && account && <KeyExportModal key={account.pubkey} pubkey={account.pubkey} onClose={() => setOpen(false)} />}
    </div>
  );
}

/** Secrets live only in this component's state and are dropped on close. */
function KeyExportModal({ pubkey, onClose }: { pubkey: string; onClose: () => void }) {
  const account = useActiveAccount();
  const stale = account?.pubkey !== pubkey;
  const source = stale ? null : exportableKey(account);

  const [format, setFormat] = useState<Format>("nsec");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [secret, setSecret] = useState<string | null>(null);
  const [revealed, setRevealed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Close if the active account switches or no longer holds a key.
  useEffect(() => {
    if (!source) onClose();
  }, [source, onClose]);
  if (!source) return null;

  // Password needed: a stored ncryptsec must be unlocked for nsec; an in-memory key
  // needs a new password for ncryptsec. The other two cases export directly.
  const needsPassword = source.kind === "encrypted" ? format === "nsec" : format === "ncryptsec";
  const newPassword = source.kind === "plain";

  function choose(next: Format) {
    setFormat(next);
    setPassword("");
    setConfirm("");
    setSecret(null);
    setRevealed(false);
    setError(null);
  }

  function direct(): string {
    if (!source) throw new Error("No key");
    return source.kind === "plain" ? encodeNsec(source.key, pubkey) : source.ncryptsec;
  }

  function unlock() {
    if (!source || busy) return;
    if (newPassword) {
      const invalid = newPasswordError(password, confirm);
      if (invalid) return setError(invalid);
    } else if (!password) return;
    setBusy(true);
    setError(null);
    // scrypt blocks the thread; yield so the busy state paints first.
    setTimeout(() => {
      try {
        setSecret(source.kind === "plain" ? encryptKey(source.key, pubkey, password) : decryptToNsec(source.ncryptsec, pubkey, password));
        setPassword("");
        setConfirm("");
      } catch (e) {
        setError(e instanceof Error && e.message === "Wrong password" ? "Wrong password" : "Could not export key");
      } finally {
        setBusy(false);
      }
    }, 0);
  }

  function value(): string | null {
    if (secret) return secret;
    if (needsPassword) return null;
    try {
      const v = direct();
      setSecret(v);
      return v;
    } catch (e) {
      toastError(e, "Could not export key");
      return null;
    }
  }

  async function copy() {
    const v = value();
    if (!v) return;
    try {
      await navigator.clipboard.writeText(v);
      toastSuccess(`${format} copied`);
    } catch (e) {
      toastError(e, "Copy failed");
    }
  }

  function toggleReveal() {
    if (revealed) return setRevealed(false);
    if (value()) setRevealed(true);
  }

  const onEnter = (e: KeyboardEvent) => {
    if (e.key === "Enter") unlock();
  };
  const ready = !needsPassword || secret !== null;

  return (
    <Modal onClose={onClose} className="max-w-md">
      <h3 className="text-lg font-bold mb-4">Export key</h3>
      <div role="tablist" className="tabs tabs-box mb-4">
        {(["nsec", "ncryptsec"] as const).map((f) => (
          <button key={f} role="tab" className={`tab flex-1 ${format === f ? "tab-active" : ""}`} onClick={() => choose(f)}>
            {f}
          </button>
        ))}
      </div>

      <div role="alert" className="alert alert-warning text-sm mb-4">
        {format === "nsec" ? "Anyone with this key controls your account." : "Anyone with this and its password controls your account."}
      </div>

      {!ready ? (
        <div className="flex flex-col gap-3">
          <input
            className="input input-bordered w-full"
            type="password"
            autoComplete={newPassword ? "new-password" : "current-password"}
            placeholder={newPassword ? "New password" : "Password"}
            aria-label={newPassword ? "New password" : "Password"}
            value={password}
            autoFocus
            onChange={(e) => setPassword(e.target.value)}
            onKeyDown={onEnter}
          />
          {newPassword && (
            <input
              className="input input-bordered w-full"
              type="password"
              autoComplete="new-password"
              placeholder="Confirm password"
              aria-label="Confirm password"
              value={confirm}
              onChange={(e) => setConfirm(e.target.value)}
              onKeyDown={onEnter}
            />
          )}
          {error && <p className="text-sm text-error">{error}</p>}
          <button className="btn btn-primary w-full" onClick={unlock} disabled={busy || !password}>
            {busy ? <span className="loading loading-spinner loading-sm" /> : <KeyRound size={16} />}
            {newPassword ? "Encrypt" : "Unlock"}
          </button>
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          <textarea
            className={`textarea textarea-bordered w-full font-mono text-sm break-all ${revealed ? "" : "blur-sm select-none"}`}
            aria-label={format}
            readOnly
            rows={3}
            value={revealed && secret ? secret : "•".repeat(format === "nsec" ? 63 : 162)}
          />
          <div className="grid grid-cols-2 gap-3">
            <button className="btn btn-outline" onClick={toggleReveal}>
              {revealed ? <EyeOff size={16} /> : <Eye size={16} />}
              {revealed ? "Hide" : "Show"}
            </button>
            <button className="btn btn-primary" onClick={() => void copy()}>
              <Copy size={16} /> Copy
            </button>
          </div>
        </div>
      )}

      <div className="modal-action">
        <button className="btn btn-ghost" onClick={onClose}>Close</button>
      </div>
    </Modal>
  );
}
