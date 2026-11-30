import { useState } from "react";
import { use$ } from "applesauce-react/hooks";
import type { ConcordClient } from "@applesauce/concord";
import { useActiveAccount } from "applesauce-react/hooks";
import { accounts, eventStore } from "../../nostr";
import { concordState$ } from "../../services/concord";
import { useDevMode } from "../../hooks/use-dev-mode";
import { getDevMode } from "../../services/dev-mode";
import { activeConcordAutomation } from "../../services/concord-automation";
import { cryptoImplementation$, cryptoStatus$ } from "../../services/crypto";
import { signatureVerificationMode$ } from "../../services/signature-verification";
import { inspectCommunityList, serializeCommunityListInspection } from "../../helpers/community-list-debug";
import { dateTime } from "../../helpers/concord-history";
import { ConfirmModal } from "../modals";
import { DebugSection, DebugTabs, Hex, KV } from "./debug-ui";

const TABS = [
  { id: "overview", label: "Overview" },
  { id: "memberships", label: "Memberships" },
  { id: "fragments", label: "Fragments" },
  { id: "tombstones", label: "Tombstones" },
  { id: "report", label: "Full report" },
] as const;
type Tab = typeof TABS[number]["id"];

/** Developer-only view; mounting it neither starts a client nor requests decryption. */
export function CommunityListDebugPage() {
  const enabled = useDevMode();
  const account = useActiveAccount();
  const state = use$(concordState$);
  if (!enabled) return <p>Enable developer mode in Advanced settings to inspect your Community List.</p>;
  if (!account || !state?.client || state.accountId !== account.id) {
    return <p role="status">The current account's community client is not available.</p>;
  }
  return <CommunityListInspector key={account.id} client={state.client} accountId={account.id} pubkey={account.pubkey} />;
}

function CommunityListInspector({ client, accountId, pubkey }: { client: ConcordClient; accountId: string; pubkey: string }) {
  // Subscribe at the view, without creating a second membership cache or service lifecycle.
  const memberships = use$(() => client.memberships$, [client]);
  const status = use$(() => client.communityListStatus$, [client]);
  use$(() => client.communityListDirty$, [client]);
  use$(() => client.phase$, [client]);
  use$(() => client.communities$, [client]);
  const events = use$(() => eventStore.timeline([{ kinds: [33302, 13302], authors: [pubkey] }]), [pubkey]);
  const cryptoPreference = use$(cryptoImplementation$);
  const cryptoStatus = use$(cryptoStatus$);
  const verification = use$(signatureVerificationMode$);
  const [tab, setTab] = useState<Tab>("overview");
  const [search, setSearch] = useState("");
  const [, refresh] = useState(0);
  const [confirm, setConfirm] = useState<"secrets" | "unlock" | "save" | null>(null);
  const [acknowledged, setAcknowledged] = useState(false);
  const [feedback, setFeedback] = useState("");
  const inspection = inspectCommunityList(client, pubkey, events ?? [], status ?? client.communityListSync.status);
  const report = {
    ...inspection,
    app_configuration: {
      automation: activeConcordAutomation,
      crypto_preference: cryptoPreference,
      crypto_status: cryptoStatus,
      signature_verification: verification,
    },
  };
  // Secrets are never serialized into the DOM or stored as a report string in state.
  const safeReport = JSON.parse(serializeCommunityListInspection(report)) as typeof report;
  const rows = safeReport.membership_summary.filter((row) =>
    `${row.name} ${row.community_id}`.toLowerCase().includes(search.toLowerCase()));
  const summary = inspection.summary;
  const assertAccount = () => {
    if (!getDevMode()) throw new Error("Developer mode is no longer enabled.");
    if (accounts.active?.id !== accountId) throw new Error("Account changed. Reopen the inspector for the current account.");
  };
  const copy = async (sensitive = false) => {
    assertAccount();
    try {
      await navigator.clipboard.writeText(serializeCommunityListInspection(report, { includePrivateKeys: sensitive }));
    } catch {
      throw new Error("Could not copy the report. Check your browser's clipboard permission and try again.");
    }
    setFeedback(sensitive
      ? "Private-key report copied."
      : "Redacted report copied.");
  };
  const details = (value: unknown) => (
    <pre className="max-h-[32rem] overflow-auto whitespace-pre-wrap break-all rounded-lg bg-base-200 p-4 text-xs">{JSON.stringify(value, null, 2)}</pre>
  );
  const open = (action: "secrets" | "unlock" | "save") => {
    setAcknowledged(false);
    setFeedback("");
    setConfirm(action);
  };
  return (
    <div className="flex flex-col gap-5">
      <p className="text-sm opacity-70">Loaded SDK state · Keys redacted</p>
      <div className="flex flex-wrap gap-2">
        <button className="btn btn-primary btn-sm" onClick={() => { void copy().catch(() => setFeedback("Copy failed. Check browser clipboard permission.")); }}>Copy redacted report</button>
        <button className="btn btn-outline btn-error btn-sm" onClick={() => open("secrets")}>Copy with private keys…</button>
        <button className="btn btn-ghost btn-sm" onClick={() => refresh((value) => value + 1)}>Refresh local snapshot</button>
      </div>
      {feedback && <p role="status" className="text-sm">{feedback}</p>}
      {!memberships && <p role="status">Waiting for the first membership snapshot…</p>}
      <DebugTabs tabs={TABS} value={tab} onChange={setTab} />
      {tab === "overview" && (
        <div className="flex flex-col gap-6">
          <DebugSection title="Current state">
            <KV label="Account"><Hex value={pubkey} /></KV>
            <KV label="Client phase">{inspection.client.phase}</KV>
            <KV label="Relay knowledge">{summary.knowledge}</KV>
            <KV label="Live memberships">{summary.live_memberships}</KV>
            <KV label="Tombstones">{summary.tombstones}</KV>
            <KV label="Unpublished changes">{inspection.client.unpublished_changes ? "Yes" : "No"}</KV>
            <KV label="Save pending">{summary.pending ? "Yes" : "No"}</KV>
            <KV label="Locked fragments">{summary.locked ? "Yes" : "No"}</KV>
            <KV label="Decrypted fragments">{summary.decrypted_fragment_count} held / {summary.declared_fragment_count} declared</KV>
            <KV label="Missing decrypted">{summary.missing_decrypted_count}</KV>
            <KV label="Repack residue">{summary.residue ? "Present" : "None in decrypted fragments"}</KV>
          </DebugSection>
          <DebugSection title="Persistence and publication">
            {details(safeReport.list_status)}
          </DebugSection>
          <DebugSection title="Actions">
            <div className="flex flex-wrap gap-2">
              <button className="btn btn-outline btn-sm" disabled={client.phase$.value !== "ready"} onClick={() => open("unlock")}>Unlock held fragments…</button>
              <button className="btn btn-outline btn-sm" disabled={client.phase$.value !== "ready"} onClick={() => open("save")}>Save encrypted list…</button>
            </div>
          </DebugSection>
        </div>
      )}
      {tab === "memberships" && (
        <DebugSection title="Loaded memberships" summary={`${rows.length} shown / ${summary.live_memberships}`}>
          <input className="input input-bordered w-full max-w-md" aria-label="Search memberships by name or community ID" placeholder="Filter by name or community ID" value={search} onChange={(event) => setSearch(event.target.value)} />
          {rows.length === 0 && <p className="opacity-60">No matching memberships.</p>}
          {rows.map((row) => {
            const entry = safeReport.loaded_memberships.entries.find((item) => item.community_id === row.community_id);
            return (
              <details key={row.community_id} className="collapse collapse-arrow border border-base-300 bg-base-200">
                <summary className="collapse-title">
                  <span className="font-semibold">{row.name || "Unnamed community"}</span>
                  <span className="text-xs opacity-70 ml-3">epoch {row.current_epoch} · rev {row.revision} · {row.engine_phase}</span>
                </summary>
                <div className="collapse-content flex flex-col gap-3">
                  <KV label="Community"><Hex value={row.community_id} /></KV>
                  <KV label="Added">{dateTime(row.added_at)}</KV>
                  <KV label="Seed → current">{row.seed_epoch} → {row.current_epoch}</KV>
                  <KV label="Private channels">{row.private_channels} held / {row.unheld_channels} known but unheld</KV>
                  <KV label="Prior roots">{row.prior_roots}</KV>
                  <KV label="Entry plaintext size">{row.local_entry_bytes.toLocaleString()} bytes</KV>
                  <KV label="Fragment indexes">{row.fragment_indexes.join(", ") || "Not in decrypted fragments"}</KV>
                  <p className="text-sm">{row.comparison}</p>
                  {details(entry)}
                </div>
              </details>
            );
          })}
        </DebugSection>
      )}
      {tab === "fragments" && (
        <div className="flex flex-col gap-5">
          <DebugSection title="Completeness and residue">
            {details({
              declared_count: summary.declared_fragment_count,
              decrypted_in_range_complete: summary.decrypted_in_range_complete,
              missing_decrypted_count: summary.missing_decrypted_count,
              missing_decrypted_indexes_preview: summary.missing_decrypted_indexes_preview,
              duplicate_residue: summary.duplicate_residue,
              dormant_residue: summary.dormant_residue,
              remote_only_memberships: summary.remote_only_memberships,
            })}
          </DebugSection>
          <DebugSection title="Decrypted fragment versions" summary="Includes dormant fragments">
            {safeReport.decrypted_fragments.length === 0 && <p>No decrypted fragments are held.</p>}
            {safeReport.decrypted_fragments.map((fragment) => (
              <details key={fragment.index} className="collapse collapse-arrow border border-base-300">
                <summary className="collapse-title">Fragment {fragment.index} · {fragment.dormant ? "dormant" : "in range"} · {fragment.document.entries.length} entries / {fragment.document.tombstones.length} tombstones</summary>
                <div className="collapse-content">{details(fragment)}</div>
              </details>
            ))}
          </DebugSection>
          <DebugSection title="Cached signed fragment events" summary="Ciphertext omitted from the redacted report">
            {details(safeReport.cached_fragment_events)}
          </DebugSection>
          <DebugSection title="Unreceived events">{details(safeReport.unreceived_events)}</DebugSection>
          <DebugSection title="Legacy kind-13302 lists" summary="Import-only; current lists publish kind 33302">
            {details(safeReport.legacy_lists)}
          </DebugSection>
        </div>
      )}
      {tab === "tombstones" && (
        <div className="flex flex-col gap-5">
          <DebugSection title="Loaded tombstones" summary={`${summary.tombstones} records`}>
            {details(safeReport.loaded_memberships.tombstones)}
          </DebugSection>
          <DebugSection title="Decrypted in-range document">{details(safeReport.fragment_document)}</DebugSection>
          <DebugSection title="All held fragments" summary="Planning union includes dormant residue">
            {details(safeReport.all_held_fragments_document)}
          </DebugSection>
        </div>
      )}
      {tab === "report" && (
        <DebugSection title="Agent handoff report" summary="Redacted JSON">
          {details(safeReport)}
        </DebugSection>
      )}
      {confirm && (
        <ConfirmModal
          title={confirm === "secrets" ? "Copy private community keys?" : confirm === "unlock" ? "Unlock held list fragments?" : "Publish your Community List?"}
          danger={confirm === "secrets"}
          confirmLabel={confirm === "secrets" ? "Copy sensitive report" : confirm === "unlock" ? "Unlock fragments" : "Encrypt and publish"}
          onClose={() => { setConfirm(null); setAcknowledged(false); }}
          body={confirm === "secrets" ? (
            <div className="flex flex-col gap-3">
              <p className="font-bold text-error">Includes community, channel and staff keys granting read or signing access.</p>
              <p>Keep private. AI services and agents may retain prompts; clipboard history may retain keys.</p>
              <p>Account signing and device encryption keys are excluded.</p>
              <label className="flex items-start gap-3 cursor-pointer">
                <input type="checkbox" className="checkbox checkbox-error checkbox-sm mt-1" checked={acknowledged} onChange={(event) => setAcknowledged(event.target.checked)} />
                <span>I understand the access granted and trust the recipient.</span>
              </label>
            </div>
          ) : confirm === "unlock" ? (
            <p>Decrypt held fragments and reconcile memberships. May trigger pending or automatic publication.</p>
          ) : (
            <p>Encrypt and publish the current list. May repack fragments.</p>
          )}
          onConfirm={async () => {
            assertAccount();
            if (confirm === "secrets") {
              if (!acknowledged) throw new Error("Acknowledge the access-key warning before copying.");
              await copy(true);
              return;
            }
            try {
              if (confirm === "unlock") await client.unlockCommunityListFragments();
              else await client.saveCommunityList();
              setFeedback(confirm === "unlock" ? "Held fragments unlocked and reconciled." : "Community List save completed.");
            } catch {
              // Do not render arbitrary SDK exception contents; inspect the redacted owner status instead.
              throw new Error("Operation failed. Inspect Persistence and publication for the current owner status.");
            }
          }}
        />
      )}
    </div>
  );
}
