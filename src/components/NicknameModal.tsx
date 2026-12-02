import { useState } from "react";
import type { ConcordCommunity } from "@applesauce/concord";
import { Modal } from "./modals";
import { useNickname } from "../hooks/use-nickname";
import { useDisplayName } from "../hooks/use-display-name";

const MAX_NICKNAME = 32;

/** Why a nickname can't be written (CORD-04 §10 writer rules), or undefined when it can. */
function nicknameProblem(name: string): string | undefined {
  if ([...name].length > MAX_NICKNAME) return `Nicknames are at most ${MAX_NICKNAME} characters.`;
  if (/\p{Cc}/u.test(name)) return "Nicknames can't contain control characters.";
}

/** Set or clear your own nickname in one community. */
export function NicknameModal({ community, pubkey, onClose }: {
  community: ConcordCommunity;
  pubkey: string;
  onClose: () => void;
}) {
  const current = useNickname(community, pubkey) ?? "";
  const profileName = useDisplayName(pubkey);
  const [draft, setDraft] = useState(current);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const name = draft.trim();
  const problem = nicknameProblem(name);

  const write = async (value: string) => {
    setBusy(true);
    setError("");
    try {
      await community.setNickname(value);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal onClose={onClose}>
      <h2 className="text-lg font-bold mb-1">Nickname</h2>
      <p className="text-sm opacity-70 mb-4">
        What this community shows instead of your profile name. Others can still see your profile name when they look
        you up.
      </p>
      <input className="input input-bordered w-full" value={draft} autoFocus placeholder={profileName}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && name && !problem && name !== current && !busy) void write(name);
        }} />
      {(problem || error) && <div className="alert alert-error text-sm mt-3">{problem ?? error}</div>}
      <div className="modal-action">
        {current && (
          <button className="btn btn-ghost mr-auto" disabled={busy} onClick={() => void write("")}>
            Clear nickname
          </button>
        )}
        <button className="btn btn-ghost" onClick={onClose}>Cancel</button>
        <button className="btn btn-primary" disabled={busy || !name || !!problem || name === current}
          onClick={() => void write(name)}>
          Save
        </button>
      </div>
    </Modal>
  );
}
