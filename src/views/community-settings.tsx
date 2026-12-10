import { useRef, useState } from "react";
import type { ReactNode } from "react";
import { distinctUntilChanged, map } from "rxjs";
import { Bug, DoorOpen, Hash, ImagePlus, Landmark, Link2, Network, RefreshCw, Shield, Trash2, Users } from "lucide-react";
import { useNavigate } from "react-router";
import { use$, useActiveAccount } from "applesauce-react/hooks";
import { useConcord } from "../hooks/use-concord";
import { useCommunity } from "../hooks/use-community";
import { useDevMode } from "../hooks/use-dev-mode";
import { clearCommunityReadState } from "../services/read-state";
import { useCommunityImage, useDecryptedImage } from "../hooks/useDecryptedImage";
import { PERM } from "@applesauce/concord";
import { MessageExpiration } from "../components/MessageExpiration";
import type { BlobPointer } from "@applesauce/concord";
import { isCurrentStaff } from "@applesauce/concord/helpers";
import { ConfirmModal } from "../components/modals";
import { toast, toastError, toastSuccess } from "../services/toasts";
import { unrekeyedWarning } from "../helpers/refounding";
import { CommunityDebugPage } from "../components/dev/CommunityDebug";
import { CommunityNetworkPage } from "../components/CommunityNetwork";
import { ChannelsPage } from "./channel-settings/ChannelsPage";
import { MembersPage } from "./community-members";
import { RolesPage } from "./community-roles";
import { InvitesPage, useCanManageInvites } from "./community-invites";
import { CommunityUpgrades } from "../components/CommunityUpgrades";
import { useCommunityUpgrades } from "../hooks/use-community-upgrades";

type PageId = "overview" | "roles" | "members" | "channels" | "invites" | "network" | "advanced" | "debug";

const PAGES: { id: PageId; label: string; icon: ReactNode; devOnly?: boolean; invites?: boolean; upgrades?: boolean }[] = [
  { id: "overview", label: "Overview", icon: <Landmark size={18} /> },
  { id: "roles", label: "Roles", icon: <Shield size={18} /> },
  { id: "members", label: "Members", icon: <Users size={18} /> },
  { id: "channels", label: "Channels", icon: <Hash size={18} /> },
  { id: "invites", label: "Invites", icon: <Link2 size={18} />, invites: true },
  { id: "network", label: "Network", icon: <Network size={18} /> },
  { id: "advanced", label: "Advanced", icon: <RefreshCw size={18} />, devOnly: true, upgrades: true },
  { id: "debug", label: "Debug", icon: <Bug size={18} />, devOnly: true },
];


// Each page below subscribes only the slices it renders, never the aggregate
// `state$` — that re-emits on every chat message (presence moves the member set),
// which would re-render the roles and channels UI on every message. These stable
// empties keep a slice's pre-fold value from being a fresh identity each render.
const NO_MEMBERS: ReadonlySet<string> = new Set();

/** Full-page community settings, with a sub-page per admin area. */
export function CommunitySettingsView({
  cid,
  page: pageParam,
  sub,
  mobileNav,
  onSelectPage,
  onClose,
}: {
  cid: string;
  page: string;
  /** A page's own sub-route, such as the open role. */
  sub?: string;
  mobileNav: ReactNode;
  onSelectPage: (page: PageId, sub?: string) => void;
  onClose: () => void;
}) {
  const account = useActiveAccount();
  const community = useCommunity(cid);
  const metadata = use$(community?.metadata$);
  // Advanced and Debug are developer-only areas — hide them from the nav, and
  // refuse to render them via a direct URL, unless dev mode is on. Advanced also
  // shows while an upgrade is available, and stays once shown so a finishing
  // upgrade doesn't yank its result modal away.
  const devMode = useDevMode();
  const upgrades = useCommunityUpgrades(cid);
  const [upgradesSeen, setUpgradesSeen] = useState(false);
  if (upgrades.length > 0 && !upgradesSeen) setUpgradesSeen(true);
  // Invites is for members who can mint links or still hold links of their own.
  const canManageInvites = useCanManageInvites(cid);
  const visiblePages = PAGES.filter(
    (p) => (devMode || !p.devOnly || (p.upgrades && upgradesSeen)) && (canManageInvites || !p.invites),
  );
  // Fall back to the overview page for an unknown/empty/hidden page value.
  const page: PageId = visiblePages.some((p) => p.id === pageParam) ? (pageParam as PageId) : "overview";

  if (!community) return null;
  const name = metadata?.name ?? community.material.name;
  const isOwner = account?.pubkey === community.material.owner;

  return (
    <div className="flex-1 flex min-w-0 bg-base-100 max-md:flex-col">
      <nav className="w-58 shrink-0 bg-base-200 px-2.5 py-4 overflow-y-auto flex flex-col gap-0.5 max-md:w-full max-md:safe-topnav max-md:flex-row max-md:items-center max-md:gap-1 max-md:py-2 max-md:overflow-x-auto max-md:overflow-y-hidden max-md:border-b max-md:border-base-300">
        {mobileNav}
        <div className="flex items-center gap-2.5 px-2 pt-1.5 pb-3 text-[11px] uppercase font-bold tracking-wide opacity-60 max-md:p-0 max-md:pr-1 max-md:shrink-0">
          <CommunityIcon name={name} cid={cid} />
          <span className="max-md:hidden">{name}</span>
        </div>
        {visiblePages.map((p) => (
          <button
            key={p.id}
            className={`btn btn-ghost btn-sm justify-start gap-2.5 w-full font-medium max-md:w-auto max-md:shrink-0 ${page === p.id ? "btn-active" : ""}`}
            onClick={() => onSelectPage(p.id)}
          >
            {p.icon}
            <span>{p.label}</span>
            {p.upgrades && upgrades.length > 0 && <span className="status status-primary ml-auto" aria-label="Upgrade available" />}
          </button>
        ))}
      </nav>
      <div className="flex-1 relative overflow-y-auto p-10 max-md:px-4 max-md:py-6">
        <div className={page === "debug" ? "w-full" : page === "members" || page === "channels" || page === "invites" ? "max-w-[880px]" : "max-w-[640px]"}>
          {page !== "debug" && <ControlKeyNotice cid={cid} />}
          {page === "overview" && <OverviewPage cid={cid} isOwner={isOwner} onClose={onClose} />}
          {page === "roles" && <RolesPage cid={cid} roleId={sub} onSelectRole={(id) => onSelectPage("roles", id)} />}
          {page === "members" && <MembersPage cid={cid} />}
          {page === "channels" && <ChannelsPage cid={cid} />}
          {page === "invites" && <InvitesPage cid={cid} />}
          {page === "network" && <CommunityNetworkPage cid={cid} />}
          {page === "advanced" && <AdvancedPage cid={cid} devMode={devMode} />}
          {page === "debug" && <CommunityDebugPage cid={cid} />}
        </div>
      </div>
    </div>
  );
}

/** Key possession and current authority are separate in split-control communities. */
function ControlKeyNotice({ cid }: { cid: string }) {
  const community = useCommunity(cid);
  const account = useActiveAccount();
  const missingSigningKey = use$(() => community?.state$.pipe(
    map((state) => Boolean(account && state.material.control_pk && !state.material.control_root &&
      isCurrentStaff(state, account.pubkey))),
    distinctUntilChanged(),
  ), [community, account?.pubkey]) ?? false;
  if (!missingSigningKey) return null;
  return (
    <div className="alert alert-warning text-sm mb-5" role="status">
      <div>
        <p className="font-semibold">Admin access isn't set up on this device yet</p>
        <p>You can read this community, but you can't change its settings from here yet.
          Restore your community keys from another device, or retry sync from the connection status.
          If that doesn't help, ask the owner to give you your role again.</p>
      </div>
    </div>
  );
}

function CommunityIcon({ name, cid }: { name: string; cid: string }) {
  const community = useCommunity(cid);
  const iconUrl = useDecryptedImage(community, "icon");
  return (
    <span className="inline-flex items-center justify-center w-7 h-7 rounded-lg overflow-hidden bg-base-300 font-semibold text-base-content shrink-0 text-[11px]">
      {iconUrl ? <img className="w-full h-full object-cover" src={iconUrl} alt="" /> : name.slice(0, 2).toUpperCase()}
    </span>
  );
}

// ---- Overview (metadata + images + dissolve) -----------------------------

function OverviewPage({ cid, isOwner, onClose }: { cid: string; isOwner: boolean; onClose: () => void }) {
  const client = useConcord();
  const account = useActiveAccount();
  const community = useCommunity(cid);
  const navigate = useNavigate();
  const metadata = use$(community?.metadata$);
  const dissolved = use$(community?.dissolved$) ?? false;
  const canManageMetadata = (use$(() => community?.can$(PERM.MANAGE_METADATA), [community]) ?? false) && !dissolved;
  const [name, setName] = useState(() => metadata?.name ?? community?.material.name ?? "");
  const [description, setDescription] = useState(() => metadata?.description ?? "");
  const [busy, setBusy] = useState(false);
  const [leaveOpen, setLeaveOpen] = useState(false);

  // Leaving is available to every member (no permission needed) — tombstone the
  // membership, purge the community's decrypted rumor caches and read cursors
  // (which are meaningless once the plaintext is gone), then leave settings.
  async function leave() {
    await client.leave(cid);
    if (account) clearCommunityReadState(account.pubkey, cid);
    onClose();
    navigate("/");
  }

  async function save() {
    if (!canManageMetadata) return;
    setBusy(true);
    try {
      await community?.admin.editMetadata({ name: name.trim(), description: description.trim() });
      toastSuccess("Community settings saved");
    } catch (e) {
      // editMetadata asserts the 64-byte name / 10000-byte description caps on
      // the *merged* result. The caps are on UTF-8 bytes, so a name well inside
      // the input's 64-character limit can still be refused.
      toastError(e, "Failed to save community settings");
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <h2 className="text-2xl font-bold mb-1">Overview</h2>
      <p className="text-sm opacity-70 leading-relaxed mb-5">The community's name, description, and images. Members see these everywhere.</p>
      {canManageMetadata && (
        <div className="mb-4">
          <label className="label text-xs font-semibold uppercase opacity-70">Images</label>
          <div className="flex flex-wrap gap-5 items-start">
            <ImageField cid={cid} which="icon" pointer={metadata?.icon} disabled={dissolved} />
            <ImageField cid={cid} which="banner" pointer={metadata?.banner} disabled={dissolved} />
          </div>
        </div>
      )}
      {canManageMetadata ? <>
      <div className="mb-4">
        <label className="label text-xs font-semibold uppercase opacity-70">Name</label>
        <input className="input input-bordered w-full" value={name} onChange={(e) => setName(e.target.value)} maxLength={64} />
      </div>
      <div className="mb-4">
        <label className="label text-xs font-semibold uppercase opacity-70">Description</label>
        <textarea className="textarea textarea-bordered w-full" value={description} onChange={(e) => setDescription(e.target.value)} rows={3} />
      </div>
      <div className="flex items-center gap-3.5 mt-5">
        <button className="btn btn-primary" onClick={save} disabled={busy}>
          {busy ? "Saving…" : "Save changes"}
        </button>
      </div>
      </> : <dl className="space-y-4">
        <div><dt className="text-xs font-semibold uppercase opacity-70">Name</dt><dd>{metadata?.name ?? community?.material.name}</dd></div>
        <div><dt className="text-xs font-semibold uppercase opacity-70">Description</dt><dd className="whitespace-pre-wrap">{metadata?.description || "No description."}</dd></div>
      </dl>}
      {community && <MessageExpiration community={community} />}
      <h3 className="text-sm uppercase tracking-wide opacity-70 font-semibold mt-6 mb-2">Danger zone</h3>
      <div className="flex flex-wrap gap-3">
        <button className="btn btn-error btn-outline gap-2" onClick={() => setLeaveOpen(true)}>
          <DoorOpen size={18} />
          Leave community
        </button>
        {isOwner && !dissolved && (
          <button
            className="btn btn-error"
            onClick={async () => {
              if (confirm("Dissolve this community permanently? This cannot be undone.")) {
                await community?.admin.dissolve();
                onClose();
              }
            }}
          >
            Dissolve community
          </button>
        )}
      </div>

      {leaveOpen && (
        <ConfirmModal
          title={`Leave ${name}?`}
          danger
          confirmLabel="Leave community"
          onClose={() => setLeaveOpen(false)}
          onConfirm={leave}
          body={
            <p>
              You'll be removed from <strong>{name}</strong> and it will disappear from your list. You
              can rejoin later with an invite link.
            </p>
          }
        />
      )}
    </>
  );
}

function ImageField({
  cid,
  which,
  pointer,
  disabled,
}: {
  cid: string;
  which: "icon" | "banner";
  pointer: BlobPointer | undefined;
  disabled: boolean;
}) {
  const community = useCommunity(cid);
  const { src: url, reason } = useCommunityImage(community, which);
  const inputRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);

  async function onFile(file: File) {
    setBusy(true);
    try {
      await community?.admin.setCommunityImage(which, file);
    } catch (e) {
      toastError(e, "Upload failed");
    } finally {
      setBusy(false);
    }
  }

  const previewSize = which === "icon" ? "w-16 h-16 rounded-xl" : "w-40 h-16 rounded-lg max-sm:w-32";
  return (
    <div className={`flex flex-col gap-1.5 ${which === "banner" ? "flex-1" : ""}`}>
      <span className="text-xs opacity-60">{which === "icon" ? "Icon" : "Banner"}</span>
      <div className="flex items-center gap-2">
        <button
          type="button"
          className={`flex items-center justify-center overflow-hidden border border-dashed border-base-300 bg-base-200 text-base-content/60 cursor-pointer hover:border-primary hover:text-base-content disabled:opacity-60 disabled:cursor-default ${previewSize}`}
          disabled={disabled || busy}
          onClick={() => inputRef.current?.click()}
          title={url ? "Replace" : "Upload"}
        >
          {url ? <img className="w-full h-full object-cover" src={url} alt="" /> : busy ? <span className="loading loading-spinner loading-sm" /> : <ImagePlus size={20} />}
        </button>
        {pointer && !busy && (
          <button
            type="button"
            className="btn btn-ghost btn-sm btn-square"
            title={`Remove ${which}`}
            disabled={disabled}
            onClick={() => {
              // Routes through editMetadata, which asserts the name/description
              // byte caps on the merged result — so it can be refused over a
              // pre-existing over-cap field this action never touched.
              void Promise.resolve().then(() => community?.admin.removeCommunityImage(which)).catch((e: unknown) =>
                toastError(e, "Remove failed"),
              );
            }}
          >
            <Trash2 size={16} />
          </button>
        )}
      </div>
      <input
        ref={inputRef}
        type="file"
        accept="image/png,image/jpeg,image/gif,image/webp"
        hidden
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (file) onFile(file);
        }}
      />
      {busy && <span className="text-xs opacity-60">Encrypting & uploading…</span>}
      {reason === "unsupported-type" && <span className="text-xs text-warning">Unsupported image (including legacy SVG). Replace with PNG, JPEG, GIF or WebP.</span>}
      {reason === "download-failed" && <span className="text-xs text-warning">Image unavailable. Check the media server connection.</span>}
      {reason === "refused" && <span className="text-xs text-warning">Image blocked: local or private server.</span>}
      {reason && reason !== "absent" && reason !== "unsupported-type" && reason !== "download-failed" && reason !== "refused" &&
        <span className="text-xs text-warning">Image unavailable ({reason}).</span>}
    </div>
  );
}

// ---- Roles ---------------------------------------------------------------

// ---- Advanced (testing/debug actions) ------------------------------------

function AdvancedPage({ cid, devMode }: { cid: string; devMode: boolean }) {
  const community = useCommunity(cid);
  const members = use$(community?.members$) ?? NO_MEMBERS;
  // Refounding requires ownership or BAN; the owner holds every bit, so asking
  // for BAN covers both.
  const dissolved = use$(community?.dissolved$) ?? false;
  const canRekey = (use$(() => community?.can$(PERM.BAN), [community]) ?? false) && !dissolved;
  const [confirm, setConfirm] = useState(false);

  // A community-wide epoch rotation is a no-exclude Refounding (CORD-06).
  async function doRekey() {
    try {
      const warning = unrekeyedWarning(await community?.admin.refound({ keep: [...members] }));
      if (warning) toast(warning, "warning");
      else toastSuccess("Epoch rotated");
    } catch (e) {
      toastError(e, "Rekey failed");
    }
  }

  return (
    <>
      <h2 className="text-2xl font-bold mb-5">Advanced</h2>

      <CommunityUpgrades cid={cid} />

      <div className="mb-6">
        <label className="label text-xs font-semibold uppercase opacity-70">Community ID</label>
        <div className="rounded-box bg-base-200 border border-base-300 p-3 font-mono text-xs break-all select-all">{cid}</div>
      </div>

      {devMode && canRekey && (
        <>
          <h3 className="text-sm uppercase tracking-wide opacity-70 font-semibold mb-2">Danger zone</h3>
          <div className="flex items-center gap-4 rounded-box border border-base-300 p-4">
            <div className="flex-1 min-w-0">
              <div className="font-semibold">Rekey</div>
              <div className="text-sm opacity-70">Rotates every key. No one is removed.</div>
            </div>
            <button className="btn btn-error" onClick={() => setConfirm(true)}>
              Rotate epoch
            </button>
          </div>
        </>
      )}

      {confirm && canRekey && (
        <ConfirmModal
          title="Rotate epoch"
          danger
          confirmLabel="Rotate epoch"
          onClose={() => setConfirm(false)}
          onConfirm={doRekey}
          body={<p>Members briefly re-sync to the new epoch.</p>}
        />
      )}
    </>
  );
}
