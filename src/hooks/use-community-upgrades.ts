import { combineLatest, distinctUntilChanged, map, of } from "rxjs";
import { use$, useActiveAccount } from "applesauce-react/hooks";
import { PERM } from "@applesauce/concord";
import { useCommunity } from "./use-community";

/** Protocol upgrades a community can still take. */
export type CommunityUpgradeId = "roles-v2" | "control-split";

/** CORD-04 §2: the switching `@everyone` edition lists at most 256 standing Channels. */
const MAX_LEGACY_CHANNELS = 256;

/**
 * The upgrades the active account can take on this community right now, in the order to take them. Empty until the
 * community's authority has settled, after dissolution, and once every upgrade has landed.
 */
export function useCommunityUpgrades(cid: string): CommunityUpgradeId[] {
  const community = useCommunity(cid);
  const pubkey = useActiveAccount()?.pubkey;
  return (
    use$(() => {
      if (!community || !pubkey) return of([] as CommunityUpgradeId[]);
      const facts$ = community.view$.pipe(
        map((view) => ({
          // Legacy material carries no split control address (CORD-02 §5, CORD-06 §3).
          legacyControl: view.material.control_pk === undefined,
          channels: view.state.channels.length,
        })),
        distinctUntilChanged((a, b) => a.legacyControl === b.legacyControl && a.channels === b.channels),
      );
      return combineLatest([
        facts$,
        community.rolesV2$,
        community.authoritative$,
        community.dissolved$,
        community.can$(PERM.BAN),
      ]).pipe(
        map(([facts, rolesV2, authoritative, dissolved, canRefound]) => {
          const upgrades: CommunityUpgradeId[] = [];
          if (!authoritative || dissolved) return upgrades;
          const isOwner = pubkey === community.material.owner;
          if (isOwner && !rolesV2 && facts.channels <= MAX_LEGACY_CHANNELS) upgrades.push("roles-v2");
          // Any compliant Refounding mints the split; the owner or a BAN holder may refound.
          if (facts.legacyControl && canRefound) upgrades.push("control-split");
          return upgrades;
        }),
        distinctUntilChanged((a, b) => a.join() === b.join()),
      );
    }, [community, pubkey]) ?? []
  );
}
