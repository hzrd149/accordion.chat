import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import { distinctUntilChanged, map } from "rxjs";
import { Check, Circle, X } from "lucide-react";
import { use$ } from "applesauce-react/hooks";
import type { RefoundingArtifactKind, RefoundingResult, Role } from "@applesauce/concord";
import { parsePermissions, permNames } from "@applesauce/concord/helpers";
import { useCommunity } from "../hooks/use-community";
import { useCommunityUpgrades } from "../hooks/use-community-upgrades";
import type { CommunityUpgradeId } from "../hooks/use-community-upgrades";
import { Modal } from "./modals";
import { unrekeyedWarning } from "../helpers/refounding";

const UPGRADES: Record<CommunityUpgradeId, { title: string; summary: string }> = {
  "roles-v2": { title: "Roles v2", summary: "Ranked roles, categories and per-channel permissions." },
  "control-split": { title: "Staff-only control key", summary: "Only staff can publish community settings." },
};

const NO_ROLES: Role[] = [];
const NO_MEMBERS: ReadonlySet<string> = new Set();

/** Available protocol upgrades for this community, each opening a modal that runs it. Renders nothing when none
 *  can be taken; an open modal stays mounted after its upgrade lands so it can show the result. */
export function CommunityUpgrades({ cid }: { cid: string }) {
  const upgrades = useCommunityUpgrades(cid);
  const [open, setOpen] = useState<CommunityUpgradeId | null>(null);

  return (
    <>
      {upgrades.length > 0 && (
        <section className="mb-6">
          <h3 className="text-sm uppercase tracking-wide opacity-70 font-semibold mb-2">Upgrades</h3>
          <div className="flex flex-col gap-2">
            {upgrades.map((id) => (
              <div key={id} className="flex items-center gap-4 rounded-box bg-base-200 border border-base-300 p-4">
                <div className="flex-1 min-w-0">
                  <div className="font-semibold">{UPGRADES[id].title}</div>
                  <div className="text-sm opacity-70">{UPGRADES[id].summary}</div>
                </div>
                <button className="btn btn-primary" onClick={() => setOpen(id)}>
                  Upgrade
                </button>
              </div>
            ))}
          </div>
        </section>
      )}
      {open === "roles-v2" && <RolesV2Modal cid={cid} onClose={() => setOpen(null)} />}
      {open === "control-split" && <ControlSplitModal cid={cid} onClose={() => setOpen(null)} />}
    </>
  );
}

// ---- Shared ---------------------------------------------------------------

type Phase = "review" | "running" | "done" | "failed";
type StepState = "pending" | "running" | "done" | "failed";

function Step({ state, children }: { state: StepState; children: ReactNode }) {
  return (
    <li className={`flex items-start gap-3 ${state === "pending" ? "opacity-50" : ""}`}>
      <span className="mt-0.5 size-5 shrink-0 grid place-items-center">
        {state === "running" && <span className="loading loading-spinner loading-sm" />}
        {state === "done" && <Check size={18} className="text-success" />}
        {state === "failed" && <X size={18} className="text-error" />}
        {state === "pending" && <Circle size={14} />}
      </span>
      <div className="min-w-0 flex-1">{children}</div>
    </li>
  );
}

function UpgradeModal({
  title,
  phase,
  error,
  review,
  progress,
  confirmLabel,
  onStart,
  onClose,
}: {
  title: string;
  phase: Phase;
  error: string | null;
  review: ReactNode;
  progress: ReactNode;
  confirmLabel: string;
  onStart: () => void;
  onClose: () => void;
}) {
  const running = phase === "running";
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && !running && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [running, onClose]);

  return (
    <Modal onClose={running ? () => {} : onClose}>
      <h2 className="text-lg font-bold mb-3">{title}</h2>
      <div className="text-sm leading-relaxed">{phase === "review" ? review : <ul className="flex flex-col gap-3">{progress}</ul>}</div>
      {error && <div className="alert alert-error text-sm mt-4 break-words">{error}</div>}
      <div className="modal-action">
        {phase === "review" ? (
          <>
            <button className="btn btn-ghost" onClick={onClose}>
              Cancel
            </button>
            <button className="btn btn-primary" onClick={onStart}>
              {confirmLabel}
            </button>
          </>
        ) : (
          <button className="btn" disabled={running} onClick={onClose}>
            {running ? "Upgrading…" : "Close"}
          </button>
        )}
      </div>
    </Modal>
  );
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex justify-between gap-4 py-1.5 border-b border-base-300 last:border-0">
      <span className="opacity-70">{label}</span>
      <span className="font-medium text-right">{children}</span>
    </div>
  );
}

function RoleDot({ color }: { color: number }) {
  return (
    <span
      className="inline-block size-2.5 rounded-full shrink-0 bg-base-content/30"
      style={color ? { backgroundColor: `#${color.toString(16).padStart(6, "0")}` } : undefined}
    />
  );
}

// ---- Roles v2 (CORD-04 §2) ------------------------------------------------

function RolesV2Modal({ cid, onClose }: { cid: string; onClose: () => void }) {
  const community = useCommunity(cid);
  const roles = use$(community?.roles$) ?? NO_ROLES;
  const rolesV2 = use$(community?.rolesV2$) ?? false;
  const channelViews = use$(community?.channelViews$);
  const channels = use$(
    () => community?.view$.pipe(map((v) => v.state.channels.length), distinctUntilChanged()),
    [community],
  ) ?? 0;
  const everyone = use$(
    () => community?.view$.pipe(map((v) => v.state.everyone?.permissions), distinctUntilChanged()),
    [community],
  );
  const [phase, setPhase] = useState<Phase>("review");
  const [published, setPublished] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Taken when the upgrade starts, so the preview survives the switch to ranked roles.
  const [carried, setCarried] = useState<Role[]>([]);
  const live = (phase === "review" ? roles : carried).filter((r) => !r.deleted);
  const channelName = (id: string) => channelViews?.find((c) => c.channel_id === id)?.name ?? id.slice(0, 8);

  async function start() {
    if (!community) return;
    setCarried(roles);
    setPhase("running");
    setError(null);
    try {
      await community.admin.activateRolesV2();
      setPublished(true);
    } catch (e) {
      setError(errorText(e));
      setPhase("failed");
    }
  }

  // The fold switching to Roles v2 is what completes the upgrade, not the publish resolving.
  useEffect(() => {
    if (published && rolesV2 && phase === "running") setPhase("done");
  }, [published, rolesV2, phase]);

  const publishState: StepState = phase === "failed" ? "failed" : published ? "done" : "running";
  const activeState: StepState = rolesV2 ? "done" : published ? "running" : "pending";
  const ranked = roles.filter((r) => !r.deleted && r.rank !== undefined);

  return (
    <UpgradeModal
      title="Upgrade to Roles v2"
      phase={phase}
      error={error}
      confirmLabel="Upgrade"
      onStart={start}
      onClose={onClose}
      review={
        <>
          <div className="mb-4">
            <Fact label="Roles carried over">{live.length}</Fact>
            <Fact label="Channels">{channels}</Fact>
          </div>
          {live.length > 0 && (
            <ul className="flex flex-col gap-1.5 mb-4">
              {live.map((role) => (
                <li key={role.role_id} className="flex items-center gap-2">
                  <RoleDot color={role.color} />
                  <span className="truncate">{role.name}</span>
                  {role.scope?.kind === "channel" && role.scope.channel_id && (
                    <span className="opacity-60 truncate">→ #{channelName(role.scope.channel_id)}</span>
                  )}
                </li>
              ))}
            </ul>
          )}
          <div className="alert alert-warning text-sm">Members on clients without Roles v2 stop following this community.</div>
        </>
      }
      progress={
        <>
          <Step state={publishState}>
            Publish {live.length} {live.length === 1 ? "role" : "roles"} and @everyone
          </Step>
          <Step state={activeState}>Roles v2 active</Step>
          {rolesV2 && (
            <Step state="done">
              <div className="mb-1">Roles ranked</div>
              <ul className="flex flex-col gap-1">
                {ranked.map((role) => (
                  <li key={role.role_id} className="flex items-center gap-2 opacity-80">
                    <RoleDot color={role.color} />
                    <span className="truncate flex-1">{role.name}</span>
                    <code className="text-xs opacity-60">{role.rank}</code>
                  </li>
                ))}
                {everyone !== undefined && (
                  <li className="flex items-center gap-2 opacity-80">
                    <RoleDot color={0} />
                    <span className="truncate flex-1">@everyone</span>
                    <span className="text-xs opacity-60">{permNames(parsePermissions(everyone)).length} permissions</span>
                  </li>
                )}
              </ul>
            </Step>
          )}
        </>
      }
    />
  );
}

// ---- Control split (CORD-06 §3) -------------------------------------------

const ARTIFACT_LABELS: Record<RefoundingArtifactKind, string> = {
  "root-rekey": "Member keys",
  "channel-rekey": "Channel keys",
  "control-compaction": "Settings snapshot",
  "guestbook-snapshot": "Guestbook snapshot",
};

function ControlSplitModal({ cid, onClose }: { cid: string; onClose: () => void }) {
  const community = useCommunity(cid);
  const members = use$(community?.members$) ?? NO_MEMBERS;
  const epoch = use$(community?.epoch$) ?? 0;
  const split = use$(
    () => community?.view$.pipe(map((v) => v.material.control_pk !== undefined), distinctUntilChanged()),
    [community],
  ) ?? false;
  const [phase, setPhase] = useState<Phase>("review");
  const [from, setFrom] = useState(epoch);
  const [kept, setKept] = useState(0);
  const [result, setResult] = useState<RefoundingResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const target = (phase === "review" ? epoch : from) + 1;

  async function start() {
    if (!community) return;
    const keep = [...members];
    setFrom(epoch);
    setKept(keep.length);
    setPhase("running");
    setError(null);
    try {
      // The upgrade is the next Refounding: every compliant base rotation mints the split control root.
      setResult(await community.admin.refound({ keep }));
    } catch (e) {
      setError(errorText(e));
      setPhase("failed");
    }
  }

  const adopted = result !== null && epoch >= result.epoch;
  const unrekeyed = unrekeyedWarning(result ?? undefined);
  useEffect(() => {
    if (adopted && split && phase === "running") setPhase("done");
  }, [adopted, split, phase]);

  const mintState: StepState = phase === "failed" ? "failed" : result ? "done" : "running";
  const adoptState: StepState = adopted ? "done" : result ? "running" : "pending";
  const splitState: StepState = adopted && split ? "done" : adopted ? "running" : "pending";

  return (
    <UpgradeModal
      title="Staff-only control key"
      phase={phase}
      error={error}
      confirmLabel="Upgrade"
      onStart={start}
      onClose={onClose}
      review={
        <>
          <div className="mb-4">
            <Fact label="Epoch">
              {epoch} → {epoch + 1}
            </Fact>
            <Fact label="Members kept">{members.size}</Fact>
            <Fact label="Members removed">0</Fact>
          </div>
          <div className="alert alert-warning text-sm">Staff on outdated clients can't edit settings until they update.</div>
        </>
      }
      progress={
        <>
          <Step state={mintState}>
            Rekey epoch {target} for {kept} {kept === 1 ? "member" : "members"}
            {result && (
              <ul className="mt-1 flex flex-col gap-0.5 opacity-70">
                {result.evidence.map((e) => (
                  <li key={e.artifact.id} className="flex justify-between gap-4">
                    <span>{ARTIFACT_LABELS[e.artifact.kind]}</span>
                    <span>
                      {e.acceptedRelays.length}/{e.relays.length} relays
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </Step>
          <Step state={adoptState}>Adopt epoch {target}</Step>
          <Step state={splitState}>Control key split</Step>
          {result && result.warnings.length > 0 && (
            <Step state="failed">
              Guestbook snapshot didn't reach enough relays
            </Step>
          )}
          {unrekeyed && <Step state="failed">{unrekeyed}</Step>}
        </>
      }
    />
  );
}
