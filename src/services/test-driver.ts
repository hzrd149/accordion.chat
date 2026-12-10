// Test driver for automated runs (Playwright performance tests). Built in only
// when VITE_TEST_DRIVER=1; never part of a normal build. It exposes
// window.__accordionTest so a harness can call the app's own services instead of
// clicking through forms.
import { PrivateKeyAccount } from "applesauce-accounts/accounts";
import { firstValueFrom, filter, map } from "rxjs";
import type { ConcordClient } from "@applesauce/concord";
import { accounts } from "../nostr";
import { concordState$ } from "./concord";
import { selectEnvelopeBackend } from "./envelope-backend";
import { sqliteWorker } from "./sqlite/envelopes";
import { logoutAccount } from "./logout";

let client: ConcordClient | null = null;
concordState$.subscribe((state) => { client = state.client; });
const concordClient = () => client;
import { openFeeds } from "../helpers/feed-debug";

let currentConcord: { status: string; error?: string; syncing: boolean } = { status: "idle", syncing: false };
concordState$.subscribe((state) => { currentConcord = state; });

const driver = {
  /**
   * Sign in with a hex or nsec key as a plain (unencrypted) account, so reloads in
   * the test profile stay signed in without an unlock step.
   */
  signIn(key: string) {
    const account = PrivateKeyAccount.fromKey(key);
    if (!accounts.getAccount(account.id)) accounts.addAccount(account);
    accounts.setActive(account.id);
    return account.pubkey;
  },
  /** Client-side navigation, as a sidebar click would do. */
  navigate(path: string) {
    history.pushState({}, "", path);
    dispatchEvent(new PopStateEvent("popstate"));
  },
  /** Resolves once the Concord client exists for the active account. */
  async concordClient() {
    await firstValueFrom(concordState$.pipe(filter((state) => Boolean(state.client))));
    return true;
  },
  concordStatus() {
    const { status, error, syncing } = currentConcord;
    return { status, error, syncing };
  },
  /** Open channel feeds: pager pages, row count and SDK sync status. */
  feed(channelId: string) {
    return openFeeds.get(channelId)?.snapshot();
  },
  /** The session's envelope backend choice. */
  envelopeBackend: () => selectEnvelopeBackend(),
  /** SQLite pool state: capacity, stored file names, open connections, journal mode. */
  sqliteInfo: () => sqliteWorker().request({ type: "info" }),
  /** Create a community on the given relays; resolves with its id. */
  async createCommunity(name: string, relays: string[]) {
    const client = await firstValueFrom(concordState$.pipe(filter((state) => state.status === "ready"), map((state) => state.client), filter(Boolean)));
    return (await client.createNewCommunity(name, "", relays)).communityId;
  },
  leave: (communityId: string) => concordClient()!.leave(communityId),
  logout: (pubkey: string) => logoutAccount(pubkey),
  communityIds() {
    return concordClient()?.communities$.value.map(({ material }) => material.community_id) ?? [];
  },
  /** Send a message to a community's first channel; resolves with the message id. */
  async send(communityId: string, text: string) {
    const community = concordClient()?.getCommunity(communityId);
    if (!community) throw new Error("No such community");
    const channels = await firstValueFrom(community.channels$.pipe(filter((list) => list.length > 0)));
    await firstValueFrom(channels[0].writeReadiness$().pipe(filter((readiness) => readiness.ready)));
    return channels[0].sendMessage({ text });
  },
  /** Plain text of the first channel's visible messages, read from local storage through the SDK. */
  async messages(communityId: string, min = 1) {
    const live = await firstValueFrom(concordState$.pipe(map((state) => state.client), filter(Boolean)));
    await firstValueFrom(live.restored$.pipe(filter(Boolean)));
    const community = live.getCommunity(communityId);
    if (!community) return [];
    const channels = await firstValueFrom(community.channels$.pipe(filter((list) => list.length > 0)));
    const rows = await firstValueFrom(channels[0].messages$.pipe(filter((list) => list.length >= min)));
    return rows.map((row) => row.rumor.content);
  },
  /** Ask the open channel's pager for its next older page, without scrolling. */
  loadOlder(channelId: string) {
    const handle = openFeeds.get(channelId);
    handle?.loadOlder();
    return Boolean(handle);
  },
};

declare global {
  interface Window { __accordionTest?: typeof driver }
}

window.__accordionTest = driver;
