import { Fragment, useMemo, useState } from "react";
import type { CSSProperties, ReactNode } from "react";
import { FlaskConical, Flower2, Inbox, Mailbox, Monitor, Moon, Radar, Search, Star, Sun, SunMoon, Trash2, User as UserIcon } from "lucide-react";
import { use$, useActiveAccount } from "applesauce-react/hooks";
import { CreateProfile, UpdateProfile } from "applesauce-actions/actions/profile";
import { AddInboxRelay, AddOutboxRelay, RemoveInboxRelay, RemoveOutboxRelay } from "applesauce-actions/actions/mailboxes";
import { AddDirectMessageRelay, RemoveDirectMessageRelay } from "applesauce-actions/actions/direct-message-relays";
import { AddBlossomServer, RemoveBlossomServer, SetDefaultBlossomServer } from "applesauce-actions/actions/blossom";
import type { ProfileContent } from "applesauce-core/helpers/profile";
import type { ISigner } from "applesauce-signers";
import { createSettingsRunner, saveRelayList, userFor } from "../helpers/settings-actions";
import { UserAvatar } from "../components/User";
import { HttpServerInfo, RelayInfo } from "../components/ServerInfo";
import {
  DARK_DAISY_THEMES,
  LIGHT_DAISY_THEMES,
  type ThemeChoice,
  type ThemeMode,
  type ThemeSlot,
} from "../services/theme";
import { useTheme } from "../hooks/use-theme";
import { useDevMode } from "../hooks/use-dev-mode";
import { setDevMode } from "../services/dev-mode";
import { useDiscoverGlobalAck } from "../hooks/use-discover-global-ack";
import { setDiscoverGlobalAck } from "../services/discover-prefs";
import { databaseLogging$, setDatabaseLogging } from "../services/database-logging";
import { envelopeBackend$, envelopeBackendOverride$, setEnvelopeBackendOverride } from "../services/envelope-backend";
import { signatureVerificationMode$, setSignatureVerificationMode } from "../services/signature-verification";
import { cryptoImplementation$, cryptoStatus$, setCryptoImplementation } from "../services/crypto";
import { activeConcordAutomation, concordAutomation$, setConcordAutomation } from "../services/concord-automation";
import { useAvailableProfileThemes } from "../hooks/use-profile-themes";
import {
  DEFAULT_OPEN_RANKING_PROVIDER,
  OPEN_RANKING_PRESETS,
  fetchOpenRankingCapabilities,
} from "../services/open-ranking";
import { useOpenRankingProvider } from "../hooks/use-open-ranking-provider";
import { toast, toastError, toastSuccess } from "../services/toasts";
import { DmClientStatus } from "./dm/DmClientStatus";
import { DmAutoDecryptToggle, DmEnabledToggle } from "./dm/DmEnabledToggle";
import { ToggleCard } from "../components/ToggleCard";
import { KeyExportSection } from "../components/KeyExport";
import { messagesEnabled$ } from "../services/messages";

const LOOKUP_RELAY_LIST_KIND = 10086;

type PageId = "profile" | "appearance" | "dm" | "relays" | "blossom" | "lookup" | "discovery" | "advanced";

// `group` starts a labelled section in the desktop nav. Network pages are the
// relay/server plumbing most people never touch, so they sit apart.
const PAGES: { id: PageId; label: string; icon: ReactNode; group?: string }[] = [
  { id: "profile", label: "Profile", icon: <UserIcon size={18} /> },
  { id: "appearance", label: "Appearance", icon: <SunMoon size={18} /> },
  { id: "relays", label: "Relays", icon: <Mailbox size={18} />, group: "Network" },
  { id: "dm", label: "Direct Messages", icon: <Inbox size={18} /> },
  { id: "blossom", label: "Media Servers", icon: <Flower2 size={18} /> },
  { id: "lookup", label: "Lookup Relays", icon: <Radar size={18} /> },
  { id: "discovery", label: "User Search", icon: <Search size={18} /> },
  { id: "advanced", label: "Advanced", icon: <FlaskConical size={18} />, group: "Other" },
];

/** Normalize a user-typed URL, prefixing `scheme://` when none is given. */
function normalizeUrl(input: string, scheme: "wss" | "https"): string | null {
  let url = input.trim();
  if (!url) return null;
  if (!/^[a-z]+:\/\//i.test(url)) url = `${scheme}://${url}`;
  try {
    return new URL(url).toString().replace(/\/$/, "");
  } catch {
    return null;
  }
}

export function SettingsView({
  page: pageParam,
  mobileNav,
  onSelectPage,
}: {
  page: string;
  mobileNav: ReactNode;
  onSelectPage: (page: PageId) => void;
}) {
  const account = useActiveAccount();
  // Fall back to the profile page for an unknown/empty page value.
  const page: PageId = PAGES.some((p) => p.id === pageParam) ? (pageParam as PageId) : "profile";

  if (!account) return null;
  const signer = account.signer as ISigner;
  const pubkey = account.pubkey;

  return (
    <div className="flex-1 flex min-w-0 bg-base-100 max-md:flex-col">
      <nav className="w-58 shrink-0 bg-base-200 p-3 overflow-y-auto flex flex-col gap-0.5 max-md:w-full max-md:safe-topnav max-md:flex-row max-md:items-center max-md:gap-1 max-md:overflow-x-auto max-md:overflow-y-hidden max-md:border-b max-md:border-base-300">
        {mobileNav}
        <div className="flex items-center gap-2.5 px-2 pt-1.5 pb-3 text-[11px] uppercase font-bold tracking-wide text-base-content/60 max-md:p-0 max-md:pr-1 max-md:shrink-0">
          <UserAvatar pubkey={pubkey} className="w-7 h-7" />
          <span className="max-md:hidden">Settings</span>
        </div>
        {PAGES.map((p) => (
          <Fragment key={p.id}>
          {p.group && (
            <div className="px-2 pt-4 pb-1 text-[11px] uppercase font-bold tracking-wide text-base-content/50 max-md:hidden">
              {p.group}
            </div>
          )}
          <button
            className={`btn btn-ghost justify-start gap-2.5 w-full font-medium max-md:w-auto max-md:shrink-0 ${page === p.id ? "btn-active" : ""}`}
            onClick={() => onSelectPage(p.id)}
          >
            {p.icon}
            <span>{p.label}</span>
          </button>
          </Fragment>
        ))}
      </nav>
      <div className="flex-1 relative overflow-y-auto p-10 max-md:px-4 max-md:py-6">
        <div className="max-w-[1120px]">
          {page === "profile" && <ProfilePage signer={signer} pubkey={pubkey} />}
          {page === "appearance" && <AppearancePage pubkey={pubkey} />}
          {page === "relays" && <MailboxesPage signer={signer} pubkey={pubkey} />}
          {page === "dm" && <DmRelaysPage signer={signer} pubkey={pubkey} />}
          {page === "blossom" && <BlossomPage signer={signer} pubkey={pubkey} />}
          {page === "lookup" && <LookupPage signer={signer} pubkey={pubkey} />}
          {page === "discovery" && <DiscoveryPage />}
          {page === "advanced" && <AdvancedPage />}
        </div>
      </div>
    </div>
  );
}

type PageProps = { signer: ISigner; pubkey: string };

// ---- Appearance ----------------------------------------------------------

const MODE_OPTIONS: { value: ThemeMode; label: string; hint: string; icon: ReactNode }[] = [
  { value: "system", label: "System", hint: "Use the light or dark slot based on your OS", icon: <Monitor size={18} /> },
  { value: "light", label: "Light", hint: "Always use your selected light theme", icon: <Sun size={18} /> },
  { value: "dark", label: "Dark", hint: "Always use your selected dark theme", icon: <Moon size={18} /> },
];

function choiceKey(choice: ThemeChoice): string {
  return choice.type === "daisy" ? `daisy:${choice.name}` : `nostr:${choice.id}`;
}

function themeLabel(choice: ThemeChoice): string {
  return choice.type === "daisy" ? choice.name : choice.title;
}

function AppearancePage({ pubkey }: { pubkey: string }) {
  const { config, resolved, setMode, setSlotTheme } = useTheme();
  const profileThemes = useAvailableProfileThemes(pubkey);
  const slots: ThemeSlot[] = config.mode === "system" ? ["light", "dark"] : [config.mode];

  return (
    <>
      <h2 className="text-2xl font-bold mb-1">Appearance</h2>
      <p className="text-sm opacity-70 leading-relaxed mb-5">
        Choose how Accordion looks. System mode is currently using the <strong>{resolved}</strong> slot.
      </p>

      <div className="mb-6 grid gap-2.5 sm:grid-cols-3">
        {MODE_OPTIONS.map((o) => {
          const active = config.mode === o.value;
          return (
            <label
              key={o.value}
              className={`flex cursor-pointer items-center gap-3 rounded-lg border p-3.5 transition-colors ${
                active ? "border-primary bg-primary/10" : "border-base-300 bg-base-200 hover:bg-base-300"
              }`}
            >
              <input
                type="radio"
                name="theme-mode"
                className="radio radio-primary radio-sm"
                value={o.value}
                checked={active}
                onChange={() => setMode(o.value)}
              />
              <span className={`flex ${active ? "text-primary" : "text-base-content/60"}`}>{o.icon}</span>
              <span className="flex min-w-0 flex-col gap-px">
                <span className="font-semibold">{o.label}</span>
                <span className="text-xs opacity-60">{o.hint}</span>
              </span>
            </label>
          );
        })}
      </div>

      <div className="flex flex-col gap-7">
        {slots.map((slot) => (
          <ThemeSlotPicker
            key={slot}
            slot={slot}
            pubkey={pubkey}
            selected={config[slot]}
            nostrThemes={profileThemes.themes}
            nostrAuthors={profileThemes.authors.length}
            fetchingNostrThemes={profileThemes.fetching}
            onFetchNostrThemes={() => void profileThemes.fetchThemes()}
            onSelect={(choice) => setSlotTheme(slot, choice)}
          />
        ))}
      </div>
    </>
  );
}

function ThemeSlotPicker({
  slot,
  pubkey,
  selected,
  nostrThemes,
  nostrAuthors,
  fetchingNostrThemes,
  onFetchNostrThemes,
  onSelect,
}: {
  slot: ThemeSlot;
  pubkey: string;
  selected: ThemeChoice;
  nostrThemes: ReturnType<typeof useAvailableProfileThemes>["themes"];
  nostrAuthors: number;
  fetchingNostrThemes: boolean;
  onFetchNostrThemes: () => void;
  onSelect: (choice: ThemeChoice) => void;
}) {
  const [query, setQuery] = useState("");
  const [tab, setTab] = useState<"builtin" | "nostr">(selected.type === "nostr" ? "nostr" : "builtin");
  const builtins = slot === "light" ? LIGHT_DAISY_THEMES : DARK_DAISY_THEMES;
  const q = query.trim().toLowerCase();
  const daisyThemes = q ? builtins.filter((name) => name.includes(q)) : builtins;
  const filteredNostr = q ? nostrThemes.filter((theme) => theme.title.toLowerCase().includes(q)) : nostrThemes;

  function selectTab(next: "builtin" | "nostr") {
    setTab(next);
    if (next === "nostr" && nostrThemes.length === 0 && !fetchingNostrThemes) onFetchNostrThemes();
  }

  return (
    <section>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-lg font-bold capitalize">{slot} theme</h3>
          <p className="text-xs text-base-content/60">Selected: {themeLabel(selected)}</p>
        </div>
        <input
          className="input input-sm w-56 max-w-full"
          value={query}
          placeholder={tab === "builtin" ? "Search built-in themes" : "Search Nostr themes"}
          onChange={(e) => setQuery(e.target.value)}
        />
      </div>

      <div className="tabs tabs-border mb-4">
        <button className={`tab ${tab === "builtin" ? "tab-active" : ""}`} onClick={() => selectTab("builtin")}>
          Built-in themes <span className="badge badge-ghost badge-xs ml-1">{daisyThemes.length}</span>
        </button>
        <button className={`tab ${tab === "nostr" ? "tab-active" : ""}`} onClick={() => selectTab("nostr")}>
          Nostr themes <span className="badge badge-ghost badge-xs ml-1">{filteredNostr.length}</span>
        </button>
      </div>

      {tab === "builtin" ? (
        <div className="flex flex-wrap gap-2">
          {daisyThemes.map((name) => {
            const choice: ThemeChoice = { type: "daisy", name };
            return (
              <ThemeOptionButton
                key={name}
                active={choiceKey(selected) === choiceKey(choice)}
                label={name}
                badge="Built-in"
                onClick={() => onSelect(choice)}
              >
                <div data-theme={name} className="flex h-12 items-center gap-1.5 rounded-lg bg-base-100 p-2 text-base-content">
                  <span className="h-7 flex-1 rounded bg-base-200" />
                  <span className="h-7 flex-1 rounded bg-base-300" />
                  <span className="h-7 flex-1 rounded bg-primary" />
                </div>
              </ThemeOptionButton>
            );
          })}
        </div>
      ) : (
        <div>
        <div className="mb-2 flex flex-wrap items-center gap-2">
          {filteredNostr.length > 0 && (
            <button className="btn btn-primary btn-xs" onClick={onFetchNostrThemes} disabled={fetchingNostrThemes || nostrAuthors === 0}>
              {fetchingNostrThemes ? "Fetching..." : "Fetch Nostr themes"}
            </button>
          )}
        </div>
        {filteredNostr.length ? (
          <div className="flex flex-wrap gap-2">
            {filteredNostr.map((theme) => {
              const choice: ThemeChoice = {
                type: "nostr",
                id: theme.id,
                title: theme.title,
                author: theme.author,
                colors: theme.colors,
                variables: theme.variables,
              };
              return (
                <ThemeOptionButton
                  key={theme.id}
                  active={choiceKey(selected) === choiceKey(choice)}
                  label={theme.title}
                  badge={theme.author === pubkey ? "You" : "Contact"}
                  onClick={() => onSelect(choice)}
                  leading={<UserAvatar pubkey={theme.author} className="h-6 w-6" />}
                >
                  <div
                    className="flex h-12 items-center gap-1.5 rounded-lg bg-base-100 p-2 text-base-content"
                    style={theme.variables as CSSProperties}
                  >
                    <span className="h-7 flex-1 rounded" style={{ background: theme.colors.background }} />
                    <span className="h-7 flex-1 rounded" style={{ background: theme.colors.text }} />
                    <span className="h-7 flex-1 rounded" style={{ background: theme.colors.primary }} />
                  </div>
                </ThemeOptionButton>
              );
            })}
          </div>
        ) : (
          <div className="rounded-lg border border-dashed border-base-300 p-5 text-sm text-base-content/70">
            <div className="font-semibold text-base-content">No Nostr themes cached yet</div>
            <div className="mt-1 text-xs text-base-content/60">
              Fetch themes published by you and your contacts from their outbox relays.
            </div>
            <button className="btn btn-primary btn-sm mt-3" onClick={onFetchNostrThemes} disabled={fetchingNostrThemes || nostrAuthors === 0}>
              {fetchingNostrThemes ? "Fetching..." : "Fetch Nostr themes"}
            </button>
          </div>
        )}
      </div>
      )}
    </section>
  );
}

function ThemeOptionButton({
  active,
  label,
  badge,
  leading,
  onClick,
  children,
}: {
  active: boolean;
  label: string;
  badge: string;
  leading?: ReactNode;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      className={`w-full rounded-xl border p-2 text-left transition-colors sm:w-56 ${
        active ? "border-primary bg-primary/10" : "border-base-300 bg-base-100 hover:border-primary/50"
      }`}
      onClick={onClick}
    >
      {children}
      <div className="mt-2 flex items-center justify-between gap-2">
        <span className="flex min-w-0 items-center gap-2">
          {leading}
          <span className="truncate text-sm font-semibold capitalize">{label}</span>
        </span>
        <span className="badge badge-ghost badge-xs shrink-0">{badge}</span>
      </div>
    </button>
  );
}

// ---- Discovery ------------------------------------------------------------

function DiscoveryPage() {
  const { provider, setProvider, resetProvider } = useOpenRankingProvider();
  const [value, setValue] = useState(provider);
  const [seededProvider, setSeededProvider] = useState(provider);
  const [busy, setBusy] = useState(false);

  if (provider !== seededProvider) {
    setSeededProvider(provider);
    setValue(provider);
  }

  async function save(test: boolean) {
    setBusy(true);
    try {
      const next = setProvider(value);
      setValue(next);
      if (test) {
        const caps = await fetchOpenRankingCapabilities(next);
        const search = caps["/search/pubkeys"];
        if (!search?.length) throw new Error("This service doesn't support searching for people");
        toastSuccess(`Working: ${search[0].name || search[0].id}`);
      } else {
        toastSuccess("Saved");
      }
    } catch (e) {
      toastError(e, "Couldn't save the search service");
    } finally {
      setBusy(false);
    }
  }

  function reset() {
    resetProvider();
    setValue(DEFAULT_OPEN_RANKING_PROVIDER);
    toast("Reset to the default service");
  }

  return (
    <>
      <h2 className="text-2xl font-bold mb-1">Discovery</h2>
      <p className="text-sm opacity-70 leading-relaxed mb-5">
        The service used to find people by name when you invite or message someone. This setting only applies to
        this browser.
      </p>
      <label className="label text-xs font-semibold uppercase opacity-70" htmlFor="open-ranking-provider">
        Search service
      </label>
      <div className="flex gap-2 flex-wrap mb-2">
        {OPEN_RANKING_PRESETS.map((preset) => {
          const active = preset.url === value;
          return (
            <button
              key={preset.url}
              type="button"
              className={`btn btn-sm ${active ? "btn-primary" : "btn-outline"}`}
              onClick={() => setValue(preset.url)}
              title={preset.hint}
            >
              {preset.label}
            </button>
          );
        })}
      </div>
      <input
        id="open-ranking-provider"
        className="input input-bordered w-full max-w-[520px]"
        value={value}
        onChange={(e) => setValue(e.target.value)}
        placeholder={DEFAULT_OPEN_RANKING_PROVIDER}
      />
      <p className="text-xs opacity-60 mt-2 max-w-[520px]">
        Pick a preset above or enter the address of another compatible search service.
      </p>
      <div className="flex gap-2 mt-4 flex-wrap">
        <button className="btn btn-primary" disabled={busy} onClick={() => void save(false)}>
          {busy ? "Saving…" : "Save"}
        </button>
        <button className="btn" disabled={busy} onClick={() => void save(true)}>
          Test
        </button>
        <button className="btn btn-ghost" disabled={busy} onClick={reset}>
          Reset default
        </button>
      </div>
    </>
  );
}

// ---- Advanced ------------------------------------------------------------

function AdvancedPage() {
  const devMode = useDevMode();
  const discoverGlobalAck = useDiscoverGlobalAck();
  const databaseLogging = use$(databaseLogging$) ?? false;
  const forceIndexedDB = use$(envelopeBackendOverride$) ?? false;
  const envelopeBackend = use$(envelopeBackend$);
  const verificationMode = use$(signatureVerificationMode$);
  const cryptoImplementation = use$(cryptoImplementation$);
  const cryptoStatus = use$(cryptoStatus$);
  const automation = use$(concordAutomation$) ?? activeConcordAutomation;
  const automationChanged = (Object.keys(activeConcordAutomation) as (keyof typeof activeConcordAutomation)[])
    .some((key) => automation[key] !== activeConcordAutomation[key]);
  return (
    <>
      <h2 className="text-2xl font-bold mb-1">Advanced</h2>
      <p className="text-sm opacity-70 leading-relaxed mb-5">
        Low-level options and troubleshooting.
      </p>

      <fieldset className="max-w-[520px]">
        <legend className="text-lg font-bold mb-1">Nostr crypto implementation</legend>
        <p className="text-sm opacity-70 leading-relaxed mb-4">
          Applies immediately. Saved in this browser. Native WebCrypto encryption remains enabled in either mode.
        </p>
        <div className="flex flex-col gap-2">
          {([
            { value: "wasm", label: "WASM (default)", hint: "Accelerate supported Concord signing, verification and public-key derivation. Falls back to JavaScript if unavailable." },
            { value: "javascript", label: "JavaScript", hint: "Use the standard JavaScript implementations for Nostr operations." },
          ] as const).map((option) => (
            <label key={option.value} className="flex items-center gap-3 p-3.5 rounded-lg border border-base-300 bg-base-200 cursor-pointer">
              <input
                type="radio"
                name="crypto-implementation"
                className="radio radio-primary radio-sm"
                checked={cryptoImplementation === option.value}
                onChange={() => setCryptoImplementation(option.value)}
              />
              <span className="flex flex-col gap-px">
                <span className="font-semibold">{option.label}</span>
                <span className="text-xs opacity-60">{option.hint}</span>
              </span>
            </label>
          ))}
        </div>
        <p role="status" className="text-xs opacity-70 mt-3">
          {cryptoStatus === "loading" ? "Initializing WASM; using JavaScript for now."
            : cryptoStatus === "fallback" ? "WASM unavailable; using JavaScript."
            : cryptoStatus === "wasm" ? "Active backend: WASM." : "Active backend: JavaScript."}
        </p>
      </fieldset>
      <fieldset className="mt-7 max-w-[520px]">
        <legend className="text-lg font-bold mb-1">Signature verification</legend>
        <p className="text-sm opacity-70 leading-relaxed mb-4">
          Applies to new events immediately. Saved in this browser.
        </p>
        <div className="flex flex-col gap-2">
          {([
            { value: "full", label: "Full verification", hint: "Verify every signature. This is the default." },
            { value: "optimistic", label: "Optimistic verification", hint: "Sample trusted-relay signatures; fully verify other events. Always check event hashes." },
            { value: "none", label: "No signature verification", hint: "Skip all signature checks. Unsafe." },
          ] as const).map((option) => (
            <label key={option.value} className="flex items-center gap-3 p-3.5 rounded-lg border border-base-300 bg-base-200 cursor-pointer">
              <input
                type="radio"
                name="signature-verification"
                className="radio radio-primary radio-sm"
                checked={verificationMode === option.value}
                onChange={() => setSignatureVerificationMode(option.value)}
              />
              <span className="flex flex-col gap-px">
                <span className="font-semibold">{option.label}</span>
                <span className="text-xs opacity-60">{option.hint}</span>
              </span>
            </label>
          ))}
        </div>
      </fieldset>
      <fieldset className="mt-7 max-w-[520px]">
        <legend className="text-lg font-bold mb-1">Concord automation</legend>
        <p className="text-sm opacity-70 leading-relaxed mb-4">
          Applies to all accounts in this browser after reload.
        </p>
        <div className="flex flex-col gap-2">
          {([
            { key: "autoUnlock", label: "Automatic unlocking", hint: "Decrypt community and invite lists with your signer. Group-key message decryption is unaffected." },
            { key: "autoSaveCommunityList", label: "Automatic community-list sync", hint: "Back up community-key updates automatically. Explicit membership changes still sync when off." },
            { key: "watchDirectInvites", label: "Watch direct invites", hint: "Watch for community and private-channel invites on startup." },
            { key: "pinUpkeep", label: "Automatic pin upkeep", hint: "Keep pins updated after edits, deletions, and key rotations." },
            { key: "historySync", label: "Historical synchronization", hint: "Backfill older messages and reconcile held historical keys in the background. Current-key sync, current messages and required authority evidence still load when this is off." },
          ] as const).map((option) => (
            <label key={option.key} className="flex items-center gap-3 p-3.5 rounded-lg border border-base-300 bg-base-200 cursor-pointer">
              <input
                type="checkbox"
                className="toggle toggle-primary"
                checked={option.key === "historySync" ? automation.historySync === "background" : automation[option.key]}
                onChange={(e) => {
                  try {
                    if (option.key === "historySync") {
                      setConcordAutomation("historySync", e.target.checked ? "background" : "off");
                    } else {
                      setConcordAutomation(option.key, e.target.checked);
                    }
                  } catch (error) {
                    toastError(error, "Could not save automation settings.");
                  }
                }}
              />
              <span className="flex flex-col gap-px">
                <span className="font-semibold">{option.label}</span>
                <span className="text-xs opacity-60">{option.hint}</span>
              </span>
            </label>
          ))}
        </div>
        {automationChanged && (
          <div className="mt-4 flex items-center gap-3">
            <button className="btn btn-primary btn-sm" onClick={() => window.location.reload()}>Reload to apply</button>
            <span role="status" className="text-xs opacity-70">Changes saved. Reloading ends any active call.</span>
          </div>
        )}
      </fieldset>
      <fieldset className="mt-7 max-w-[520px]">
        <legend className="text-lg font-bold mb-3">Discover</legend>
        <button
          type="button"
          className="btn"
          disabled={!discoverGlobalAck}
          onClick={() => {
            setDiscoverGlobalAck(false);
            toast("Discover warning reset");
          }}
        >
          Reset Global warning
        </button>
      </fieldset>
      <fieldset className="mt-7 max-w-[520px]">
        <legend className="text-lg font-bold mb-1">Developer options</legend>
        <p className="text-sm opacity-70 leading-relaxed mb-4">
          Applies immediately. Saved in this browser.
        </p>
        <div className="flex flex-col gap-2">
          <ToggleCard
            checked={databaseLogging}
            onChange={setDatabaseLogging}
            label="Database and performance logging"
            hint="Log cache and rumor database queries and timings. Enable Verbose in the browser console."
          />
          <ToggleCard
            checked={forceIndexedDB}
            onChange={setEnvelopeBackendOverride}
            label="Store message history in IndexedDB"
            hint={`Instead of SQLite. Applies after reload. Now: ${envelopeBackend?.backend === "sqlite" ? "SQLite" : "IndexedDB"}.`}
          />
          <ToggleCard
            checked={devMode}
            onChange={setDevMode}
            label="Enable developer mode"
            hint="Show developer tools and raw message details."
          />
        </div>
      </fieldset>
    </>
  );
}

// ---- Profile (kind 0) ----------------------------------------------------

const PROFILE_FIELDS: { key: keyof ProfileContent; label: string; placeholder: string; type?: string }[] = [
  { key: "name", label: "Username", placeholder: "satoshi" },
  { key: "display_name", label: "Display name", placeholder: "Satoshi Nakamoto" },
  { key: "picture", label: "Avatar URL", placeholder: "https://…/avatar.png", type: "url" },
  { key: "banner", label: "Banner URL", placeholder: "https://…/banner.png", type: "url" },
  { key: "website", label: "Website", placeholder: "https://example.com", type: "url" },
  { key: "nip05", label: "Verified address", placeholder: "name@domain.com" },
  { key: "lud16", label: "Lightning address", placeholder: "name@wallet.com" },
];

function ProfilePage({ signer, pubkey }: PageProps) {
  const user = useMemo(() => userFor(pubkey), [pubkey]);
  const runner = useMemo(() => createSettingsRunner(signer, pubkey), [signer, pubkey]);
  const profile = use$(() => user.profile$, [user]);

  const [form, setForm] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);

  // Seed the form from the loaded profile once (and whenever a fresh copy loads).
  // Reset during render (keyed on the profile object) rather than in an effect,
  // avoiding a cascading render each time the profile stream emits.
  const [seededFrom, setSeededFrom] = useState<typeof profile | undefined>(undefined);
  if (profile !== seededFrom) {
    setSeededFrom(profile);
    const m = (profile?.metadata ?? {}) as Record<string, unknown>;
    const next: Record<string, string> = {};
    for (const f of PROFILE_FIELDS) next[f.key as string] = (m[f.key as string] as string) ?? "";
    next.about = (m.about as string) ?? "";
    setForm(next);
  }

  function set(key: string, value: string) {
    setForm((f) => ({ ...f, [key]: value }));
  }

  async function save() {
    setBusy(true);
    try {
      const content: Partial<ProfileContent> = {};
      for (const f of PROFILE_FIELDS) {
        const v = form[f.key as string]?.trim();
        if (v) (content as Record<string, unknown>)[f.key as string] = v;
      }
      const about = form.about?.trim();
      if (about) content.about = about;
      // UpdateProfile merges into an existing kind 0; new users have none yet.
      await runner.run(profile ? UpdateProfile : CreateProfile, content);
      toastSuccess("Profile saved");
    } catch (e) {
      toastError(e, "Failed to save profile");
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <h2 className="text-2xl font-bold mb-1">Profile</h2>
      <p className="text-sm opacity-70 leading-relaxed mb-5">Your public profile. Anyone can see this.</p>
      {form.banner ? (
        <div className="h-30 rounded-lg bg-base-200 bg-cover bg-center" style={{ backgroundImage: `url(${form.banner})` }} />
      ) : (
        <div className="h-30 rounded-lg bg-base-200 border border-dashed border-base-300" />
      )}
      <div className="-mt-11 mb-4 ml-4">
        {form.picture ? (
          <img className="w-20 h-20 rounded-full object-cover border-[6px] border-base-100 bg-base-200" src={form.picture} alt="" />
        ) : (
          <UserAvatar pubkey={pubkey} className="w-20 h-20 border-[6px] border-base-100" />
        )}
      </div>
      {PROFILE_FIELDS.map((f) => (
        <div className="mb-4" key={f.key as string}>
          <label className="label text-xs font-semibold uppercase opacity-70">{f.label}</label>
          <input
            className="input input-bordered w-full"
            type={f.type ?? "text"}
            value={form[f.key as string] ?? ""}
            placeholder={f.placeholder}
            onChange={(e) => set(f.key as string, e.target.value)}
          />
        </div>
      ))}
      <div className="mb-4">
        <label className="label text-xs font-semibold uppercase opacity-70">About</label>
        <textarea className="textarea textarea-bordered w-full" value={form.about ?? ""} rows={4} placeholder="Tell people about yourself" onChange={(e) => set("about", e.target.value)} />
      </div>
      <div className="flex items-center gap-3.5 mt-5">
        <button className="btn btn-primary" onClick={save} disabled={busy}>
          {busy ? "Saving…" : "Save profile"}
        </button>
      </div>
      <KeyExportSection />
    </>
  );
}

// ---- Reusable relay/server list editor -----------------------------------

function RelayListEditor({
  items,
  placeholder,
  scheme = "wss",
  onAdd,
  onRemove,
  renderExtra,
}: {
  items: string[];
  placeholder: string;
  scheme?: "wss" | "https";
  onAdd: (url: string) => Promise<void>;
  onRemove: (url: string) => Promise<void>;
  renderExtra?: (url: string, index: number) => ReactNode;
}) {
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);

  async function add() {
    const url = normalizeUrl(input, scheme);
    if (!url) {
      toast("Enter a valid URL", "error");
      return;
    }
    setBusy(true);
    try {
      await onAdd(url);
      setInput("");
    } catch (e) {
      toastError(e, "Failed to add");
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <div className="flex gap-2.5 max-sm:flex-col">
        <input
          className="input input-bordered flex-1"
          value={input}
          placeholder={placeholder}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && add()}
        />
        <button className="btn btn-primary max-sm:self-end" onClick={add} disabled={busy || !input.trim()}>
          Add
        </button>
      </div>
      {items.length === 0 ? (
        <p className="text-sm opacity-70 leading-relaxed mt-3">None configured yet.</p>
      ) : (
        <ul className="mt-3.5 flex flex-col gap-1">
          {items.map((url, i) => (
            <li key={url} className="flex items-center gap-2.5 px-3 py-2 bg-base-200 rounded-md min-w-0">
              {scheme === "wss" ? <RelayInfo url={url} /> : <HttpServerInfo url={url} />}
              {renderExtra?.(url, i)}
              <button className="btn btn-ghost btn-sm btn-circle hover:text-error" title="Remove" onClick={() => void onRemove(url).catch((e: unknown) => toastError(e, "Failed to remove"))}>
                <Trash2 size={16} />
              </button>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

// ---- NIP-65 mailboxes (kind 10002) ---------------------------------------

function MailboxesPage({ signer, pubkey }: PageProps) {
  const user = useMemo(() => userFor(pubkey), [pubkey]);
  const runner = useMemo(() => createSettingsRunner(signer, pubkey), [signer, pubkey]);
  const inboxes = use$(() => user.inboxes$, [user]) ?? [];
  const outboxes = use$(() => user.outboxes$, [user]) ?? [];

  return (
    <>
      <h2 className="text-2xl font-bold mb-1">Relays</h2>
      <p className="text-sm opacity-70 leading-relaxed mb-5">
        Relays are the servers that carry your posts. <strong>Outbox</strong> relays are where you publish; other
        people read your posts there. <strong>Inbox</strong> relays are where others send you replies and mentions.
      </p>
      <h3 className="text-sm uppercase tracking-wide opacity-70 font-semibold mt-6 mb-2">Outbox (write)</h3>
      <RelayListEditor
        items={outboxes}
        placeholder="wss://relay.example.com"
        onAdd={(url) => runner.run(AddOutboxRelay, url)}
        onRemove={(url) => runner.run(RemoveOutboxRelay, url)}
      />
      <h3 className="text-sm uppercase tracking-wide opacity-70 font-semibold mt-7 mb-2">Inbox (read)</h3>
      <RelayListEditor
        items={inboxes}
        placeholder="wss://relay.example.com"
        onAdd={(url) => runner.run(AddInboxRelay, url)}
        onRemove={(url) => runner.run(RemoveInboxRelay, url)}
      />
    </>
  );
}

// ---- DM inbox relays (kind 10050) ----------------------------------------

function DmRelaysPage({ signer, pubkey }: PageProps) {
  const user = useMemo(() => userFor(pubkey), [pubkey]);
  const runner = useMemo(() => createSettingsRunner(signer, pubkey), [signer, pubkey]);
  const relays = use$(() => user.directMessageRelays$, [user]) ?? [];
  const enabled = use$(messagesEnabled$);

  return (
    <>
      <h2 className="text-2xl font-bold mb-1">Direct Messages</h2>
      <p className="text-sm opacity-70 leading-relaxed mb-3">
        Private, end-to-end encrypted messages. These choices are saved in this browser.
      </p>
      {/* Side by side when the page is wide enough, stacked otherwise. */}
      <div className="flex flex-wrap gap-2">
        <DmEnabledToggle className="flex-1 basis-80" />
        <DmAutoDecryptToggle className="flex-1 basis-80" />
      </div>
      <h3 className="text-lg font-bold mt-10 mb-1">Direct message inboxes</h3>
      <p className="text-sm opacity-70 leading-relaxed mb-5">
        Where people send your encrypted direct messages. List a couple of reliable relays so messages always reach
        you.
      </p>
      <RelayListEditor
        items={relays}
        placeholder="wss://relay.example.com"
        onAdd={(url) => runner.run(AddDirectMessageRelay, url)}
        onRemove={(url) => runner.run(RemoveDirectMessageRelay, url)}
      />
      {enabled && <DmClientStatus />}
    </>
  );
}

// ---- Blossom servers (kind 10063) ----------------------------------------

function BlossomPage({ signer, pubkey }: PageProps) {
  const user = useMemo(() => userFor(pubkey), [pubkey]);
  const runner = useMemo(() => createSettingsRunner(signer, pubkey), [signer, pubkey]);
  const servers = (use$(() => user.blossomServers$, [user]) ?? []).map((u) => u.toString().replace(/\/$/, ""));

  return (
    <>
      <h2 className="text-2xl font-bold mb-1">Media Servers</h2>
      <p className="text-sm opacity-70 leading-relaxed mb-5">
        Servers that host your images and files. The first server is your default — uploads go there first.
      </p>
      <RelayListEditor
        items={servers}
        placeholder="https://blossom.example.com"
        scheme="https"
        onAdd={(url) => runner.run(AddBlossomServer, url)}
        onRemove={(url) => runner.run(RemoveBlossomServer, new URL(url))}
        renderExtra={(url, i) =>
          i === 0 ? (
            <span className="badge badge-primary badge-sm">Default</span>
          ) : (
            <button className="btn btn-ghost btn-sm btn-circle" title="Set as default" onClick={() => void runner.run(SetDefaultBlossomServer, new URL(url)).catch((e: unknown) => toastError(e, "Failed to set default"))}>
              <Star size={16} />
            </button>
          )
        }
      />
    </>
  );
}

// ---- Indexer / lookup relays (kind 10086) --------------------------------

function LookupPage({ signer, pubkey }: PageProps) {
  const user = useMemo(() => userFor(pubkey), [pubkey]);
  const list = use$(() => user.lookupRelayList$, [user]);
  const relays = list?.relays ?? [];

  async function replace(next: string[]) {
    await saveRelayList(signer, pubkey, LOOKUP_RELAY_LIST_KIND, next);
  }

  return (
    <>
      <h2 className="text-2xl font-bold mb-1">Lookup Relays</h2>
      <p className="text-sm opacity-70 leading-relaxed mb-5">
        Relays that keep a directory of profiles across the network. They're used to find people when Accordion doesn't
        yet know where they post.
      </p>
      <RelayListEditor
        items={relays}
        placeholder="wss://index.example.com"
        onAdd={(url) => replace([...new Set([...relays, url])])}
        onRemove={(url) => replace(relays.filter((r) => r !== url))}
      />
    </>
  );
}
