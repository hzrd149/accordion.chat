import { useState } from "react";
import type { ReactNode } from "react";
import { PERM } from "@applesauce/concord";
import type { Role } from "@applesauce/concord";
import { Check, Minus, X } from "lucide-react";
import { use$ } from "applesauce-react/hooks";
import { useCommunity } from "../../hooks/use-community";
import type { ChannelOverwrite, ChannelOverwriteTarget as OverwriteTarget } from "@applesauce/concord/helpers";
import { useCommunityUserNames } from "../../hooks/use-user-search";
import { compareRoles, isCommunityRole } from "../../helpers/roles";
import { UserName } from "../../components/User";
import { toastError } from "../../services/toasts";
import { CHANNEL_PERMS } from "./shared";

const NO_ROLES: Role[] = [];
const NO_MEMBERS: ReadonlySet<string> = new Set();
const NO_RULES: readonly ChannelOverwrite[] = [];

type Decision = "allow" | "inherit" | "deny";

function targetKey(target: OverwriteTarget): string {
  return target.kind === "everyone" ? "everyone" : `${target.kind}:${target.id}`;
}

/**
 * CORD-04 §8 overwrites for one channel or category scope: per target (@everyone,
 * a role, or a member) each channel permission is allowed, denied, or left to the
 * community-wide roles. Read-only without Manage Roles; the SDK also refuses
 * overrides the caller doesn't outrank, which surface as toasts.
 */
export function PermissionOverrides({ cid, scope, canEdit }: { cid: string; scope: string; canEdit: boolean }) {
  const community = useCommunity(cid);
  const overwrites = use$(community?.channelOverwrites$);
  const roles = use$(community?.roles$) ?? NO_ROLES;
  const members = use$(community?.members$) ?? NO_MEMBERS;
  const memberNames = useCommunityUserNames(community);
  const rules = overwrites?.get(scope) ?? NO_RULES;
  const [selected, setSelected] = useState<string>("everyone");
  const [extra, setExtra] = useState<OverwriteTarget[]>([]);
  const [busy, setBusy] = useState(false);

  const communityRoles = roles.filter(isCommunityRole).sort(compareRoles);
  const targets: OverwriteTarget[] = [{ kind: "everyone" }];
  const seen = new Set(["everyone"]);
  for (const t of [...rules.map((r) => r.target), ...extra]) {
    if (seen.has(targetKey(t))) continue;
    seen.add(targetKey(t));
    targets.push(t);
  }
  const current = targets.find((t) => targetKey(t) === selected) ?? targets[0];
  const rule = rules.find((r) => targetKey(r.target) === targetKey(current));
  const allow = rule?.allow ?? 0n;
  const deny = rule?.deny ?? 0n;

  const addableRoles = communityRoles.filter((r) => !seen.has(`role:${r.role_id}`));
  const addableMembers = [...members]
    .filter((m) => m !== community?.material.owner && !seen.has(`member:${m}`))
    .map((m) => ({ pubkey: m, name: memberNames.get(m) ?? m.slice(0, 12) }))
    .sort((a, b) => a.name.localeCompare(b.name));

  function addTarget(target: OverwriteTarget) {
    setExtra((list) => [...list, target]);
    setSelected(targetKey(target));
  }

  async function write(nextAllow: bigint, nextDeny: bigint) {
    if (!community) return;
    setBusy(true);
    try {
      await community.admin.setChannelOverwrite(scope, current, nextAllow, nextDeny);
    } catch (e) {
      toastError(e, "Couldn't update permissions");
    } finally {
      setBusy(false);
    }
  }

  function decide(bit: bigint, decision: Decision) {
    const a = decision === "allow" ? allow | bit : allow & ~bit;
    const d = decision === "deny" ? deny | bit : deny & ~bit;
    if (a !== allow || d !== deny) void write(a, d);
  }

  function targetLabel(t: OverwriteTarget) {
    if (t.kind === "everyone") return <>@everyone</>;
    if (t.kind === "role") return <>{roles.find((r) => r.role_id === t.id)?.name ?? "Unknown role"}</>;
    return <UserName pubkey={t.id} community={community} />;
  }

  return (
    <div>
      <div className="flex gap-1.5 flex-wrap mb-3">
        {targets.map((t) => {
          const key = targetKey(t);
          const r = rules.find((x) => targetKey(x.target) === key);
          const changed = r && (r.allow | r.deny) !== 0n;
          return (
            <button key={key} className={`btn btn-sm ${key === targetKey(current) ? "btn-primary" : "btn-ghost bg-base-200"}`} onClick={() => setSelected(key)}>
              <span className="max-w-40 truncate">{targetLabel(t)}</span>
              {changed && <span className="badge badge-xs">{countBits(r.allow | r.deny)}</span>}
            </button>
          );
        })}
        {canEdit && (addableRoles.length > 0 || addableMembers.length > 0) && (
          <select className="select select-sm select-bordered w-auto" value="" onChange={(e) => {
            const [kind, id] = e.target.value.split(":");
            if (kind === "role" || kind === "member") addTarget({ kind, id });
          }}>
            <option value="">Add role or member…</option>
            {addableRoles.length > 0 && <optgroup label="Roles">
              {addableRoles.map((r) => <option key={r.role_id} value={`role:${r.role_id}`}>{r.name}</option>)}
            </optgroup>}
            {addableMembers.length > 0 && <optgroup label="Members">
              {addableMembers.map((m) => <option key={m.pubkey} value={`member:${m.pubkey}`}>{m.name}</option>)}
            </optgroup>}
          </select>
        )}
      </div>

      <div className="rounded-box border border-base-300 divide-y divide-base-300">
        {CHANNEL_PERMS.map(({ perm, label, hint }) => {
          const bit = PERM[perm];
          const decision: Decision = allow & bit ? "allow" : deny & bit ? "deny" : "inherit";
          return (
            <div key={perm} className="flex items-center gap-3 px-3 py-2 max-sm:flex-wrap">
              <div className="min-w-0 flex-1">
                <div className="text-sm font-medium">{label}</div>
                <div className="text-xs opacity-60">{hint}</div>
              </div>
              <div className="join" role="radiogroup" aria-label={label}>
                <TriButton active={decision === "deny"} disabled={!canEdit || busy} title="Deny" tone="btn-error" onClick={() => decide(bit, "deny")}><X size={14} /></TriButton>
                <TriButton active={decision === "inherit"} disabled={!canEdit || busy} title="Use role defaults" tone="btn-neutral" onClick={() => decide(bit, "inherit")}><Minus size={14} /></TriButton>
                <TriButton active={decision === "allow"} disabled={!canEdit || busy} title="Allow" tone="btn-success" onClick={() => decide(bit, "allow")}><Check size={14} /></TriButton>
              </div>
            </div>
          );
        })}
      </div>
      <div className="flex items-center gap-2 mt-2 flex-wrap">
        <p className="text-xs opacity-60 flex-1">
          <X size={11} className="inline" /> deny · <Minus size={11} className="inline" /> use role defaults · <Check size={11} className="inline" /> allow.
          {current.kind === "everyone" ? " @everyone applies to every member." : " Member rules beat role rules, which beat @everyone."}
        </p>
        {canEdit && rule && (rule.allow | rule.deny) !== 0n && (
          <button className="btn btn-ghost btn-xs" disabled={busy} onClick={() => void write(0n, 0n)}>Clear overrides</button>
        )}
      </div>
    </div>
  );
}

function TriButton({ active, disabled, title, tone, onClick, children }: {
  active: boolean; disabled: boolean; title: string; tone: string; onClick: () => void; children: ReactNode;
}) {
  return (
    <button type="button" role="radio" aria-checked={active} title={title} disabled={disabled}
      className={`btn btn-xs join-item ${active ? tone : "btn-ghost bg-base-200"}`} onClick={onClick}>
      {children}
    </button>
  );
}

function countBits(value: bigint): number {
  let n = 0;
  for (let v = value; v > 0n; v >>= 1n) n += Number(v & 1n);
  return n;
}
