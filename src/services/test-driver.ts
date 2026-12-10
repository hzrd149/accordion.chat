// Test driver for automated runs (Playwright performance tests). Built in only
// when VITE_TEST_DRIVER=1; never part of a normal build. It exposes
// window.__accordionTest so a harness can call the app's own services instead of
// clicking through forms.
import { PrivateKeyAccount } from "applesauce-accounts/accounts";
import { firstValueFrom, filter } from "rxjs";
import { accounts } from "../nostr";
import { concordState$ } from "./concord";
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
