import type { CommunityState, JoinMaterial } from "@applesauce/concord";
import { activePause } from "@applesauce/concord/helpers";

// Which revision of each versioned Concord feature a community runs, read from
// its join material and folded Control state. Several spec revisions switch
// on community-wide events (the control_root split, Roles v2 activation), and a
// lot of behaviour keys off them; this lays them out in one place for the
// developer Debug page and its copied report.

/**
 * `current` is the latest revision, `legacy` an older one still in force,
 * `unavailable` a feature the community's revision lacks, `warning` evidence the
 * SDK hasn't settled. Plain `info` rows describe usage with no revision.
 */
export type FeatureTone = "current" | "legacy" | "unavailable" | "warning" | "info";

export interface CommunityFeature {
  id: string;
  feature: string;
  /** Spec section that defines it. */
  spec: string;
  /** The revision or mode in force, in a few words. */
  mode: string;
  tone: FeatureTone;
  /** Short facts about how the community uses it. */
  details: string[];
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

function duration(seconds: number): string {
  const units: [number, string][] = [[86_400, "day"], [3_600, "hour"], [60, "minute"]];
  for (const [size, unit] of units) if (seconds >= size && seconds % size === 0) return plural(seconds / size, unit);
  return plural(seconds, "second");
}

/** Every versioned feature, in spec order. `now` is Unix seconds. */
export function communityFeatures(material: JoinMaterial, state: CommunityState | undefined, now: number): CommunityFeature[] {
  const v2 = !!state?.everyone;
  const needsV2 = "needs Roles v2";
  const features: CommunityFeature[] = [];

  features.push(material.control_pk
    ? {
        id: "control", feature: "Control plane", spec: "CORD-02 §2", mode: "split control_root", tone: "current",
        details: [material.control_root ? "staff signing root held here" : "read only on this device"],
      }
    : {
        id: "control", feature: "Control plane", spec: "CORD-02 §2", mode: "legacy (pre-split)", tone: "legacy",
        details: ["keyed by the member-held derivation; a Refounding upgrades it (CORD-06 §3)"],
      });

  if (!state) return features;

  const live = state.roles.filter((r) => !r.deleted);
  if (v2) {
    const activation = state.controlVerification?.activation;
    const legacyList = state.everyone?.legacy ?? activation?.legacy;
    features.push({
      id: "roster", feature: "Roster", spec: "CORD-04 §2", mode: "Roles v2 (vsk 13)", tone: "current",
      details: [
        plural(live.length, "ranked role"),
        ...(activation ? [`activated ${new Date(activation.witness.edition.ms).toISOString()}`] : []),
        legacyList ? `${plural(legacyList.length, "channel")} on the legacy list` : "no legacy channel list",
        `@everyone permissions ${state.everyone!.permissions}`,
      ],
    });
  } else {
    const scoped = live.filter((r) => r.scope?.kind === "channel").length;
    features.push({
      id: "roster", feature: "Roster", spec: "CORD-04 §2", mode: "legacy Roster (vsk 1)", tone: "legacy",
      details: [plural(live.length, "positioned role"), ...(scoped ? [`${scoped} channel-scoped`] : [])],
    });
  }

  features.push({
    id: "editions", feature: "Edition marking", spec: "CORD-04 §1",
    mode: v2 ? "marked (eh 2 + eb)" : "unmarked", tone: v2 ? "current" : "legacy", details: [],
  });

  const privateCount = state.channels.filter((c) => c.private).length;
  features.push({
    id: "channel-metadata", feature: "Private channel metadata", spec: "CORD-03 §2",
    mode: v2 ? "sealed under the channel key" : "plain", tone: v2 ? "current" : "legacy",
    details: [plural(privateCount, "private channel"), `${state.channels.filter((c) => c.view === "forum").length} forum`],
  });

  features.push({
    id: "privacy-conversion", feature: "Public ↔ private conversion", spec: "CORD-03 §2",
    mode: v2 ? "available" : needsV2, tone: v2 ? "current" : "unavailable", details: [],
  });

  if (v2) {
    const suspended = state.suspendedChannelPolicy?.size ?? 0;
    const overwrites = [...(state.channelOverwrites?.values() ?? [])].reduce((n, list) => n + list.length, 0);
    features.push({
      id: "channel-permissions", feature: "Channel permissions", spec: "CORD-04 §8",
      mode: "overwrites", tone: suspended ? "warning" : "current",
      details: [
        `${plural(overwrites, "overwrite")} in ${plural(state.channelOverwrites?.size ?? 0, "scope")}`,
        `${plural(state.channelSync?.size ?? 0, "channel")} synced to a category`,
        ...(suspended ? [`${plural(suspended, "scope")} with unsettled evidence`] : []),
      ],
    });
  } else {
    features.push({
      id: "channel-permissions", feature: "Channel permissions", spec: "CORD-04 §8",
      mode: "channel-scoped roles", tone: "legacy", details: ["MANAGE_MESSAGES is server-wide"],
    });
  }

  const categories = (state.categories ?? []).filter((c) => !c.deleted).length;
  features.push({
    id: "categories", feature: "Categories", spec: "CORD-03 §4",
    mode: v2 ? "available" : needsV2, tone: v2 ? "current" : "unavailable",
    details: v2 ? [plural(categories, "category")] : [],
  });

  const activeTimeouts = [...(state.timeouts?.values() ?? [])].filter((t) => t.from <= now && now < t.until).length;
  features.push({
    id: "tenure", feature: "Timeouts", spec: "CORD-04 §9",
    mode: v2 ? "available" : needsV2, tone: v2 ? "current" : "unavailable",
    details: v2 ? [`${activeTimeouts} active`] : [],
  });

  features.push({
    id: "nicknames", feature: "Nicknames", spec: "CORD-04 §10",
    mode: v2 ? "CHANGE_NICKNAME gated" : "anyone may name themselves", tone: v2 ? "current" : "legacy",
    details: v2 ? [plural([...(state.nicknames?.values() ?? [])].filter((n) => n.name).length, "nickname")] : [],
  });

  const ledgers = state.controlVerification?.writerLedgers?.size ?? 0;
  features.push({
    id: "writers", feature: "Write-restricted channels", spec: "CORD-03 §1",
    mode: ledgers ? "Writers ledger (vsk 18)" : "none", tone: "info",
    details: ledgers ? [plural(ledgers, "channel")] : [],
  });

  const expiration = state.metadata?.message_expiration;
  features.push({
    id: "expiration", feature: "Disappearing messages", spec: "CORD-08 §1",
    mode: typeof expiration === "number" && expiration > 0 ? `after ${duration(expiration)}` : "off", tone: "info", details: [],
  });

  features.push({
    id: "invite-links", feature: "Invite link Registry", spec: "CORD-05 §5",
    mode: state.inviteLinks.size ? "public" : "invite only", tone: "info",
    details: state.inviteLinks.size ? [plural(state.inviteLinks.size, "live link signer")] : [],
  });

  const pause = activePause(state, now);
  const paused = !!pause;
  features.push({
    id: "pause", feature: "Pause signal", spec: "Armada (vsk 12)",
    mode: paused ? "paused" : "not paused", tone: paused ? "warning" : "info",
    details: paused && pause?.until ? [`until ${new Date(pause.until * 1000).toISOString()}`] : [],
  });

  return features;
}
