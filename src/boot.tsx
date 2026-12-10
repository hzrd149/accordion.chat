/**
 * The application proper. Loaded by `main.tsx` only after this tab holds the single-tab lock: importing it opens the
 * public event cache, and `boot` starts the account, Concord and DM clients.
 */
import type { Root } from "react-dom/client";
import { BrowserRouter } from "react-router";
import { EventStoreProvider, AccountsProvider } from "applesauce-react/providers";
import { eventStore, accounts, loadAccounts } from "./nostr";
import { App } from "./views/App";
import { startMessages, stopMessages } from "./services/messages";
import { startConcord, stopConcord } from "./services/concord";
import { retireAccountResources } from "./services/account-lifecycle";
import { shutdownSqlite } from "./services/sqlite/envelopes";
import { MessagesNotice } from "./components/MessagesNotice";
import { Toaster } from "./components/Toaster";
import { initializeLogout } from "./services/logout";
import "yet-another-react-lightbox/styles.css";

export function boot(root: Root) {
  // Ask the browser not to evict local history under storage pressure; refusal is fine.
  void navigator.storage?.persist?.().catch(() => false);
  loadAccounts();
  initializeLogout();
  startConcord();
  startMessages();
  // Automated-test hooks (window.__accordionTest); compiled out unless VITE_TEST_DRIVER=1.
  if (import.meta.env.VITE_TEST_DRIVER === "1") void import("./services/test-driver");

  // NOTE: intentionally NOT wrapped in <StrictMode>. StrictMode's dev-only
  // mount → unmount → remount double-invoke tears down and rebuilds the LiveKit
  // call's Room + E2EE Web Worker mid-handshake (the worker is terminated on the
  // throwaway mount's cleanup, the Room disconnected), which leaves media E2EE
  // half-initialized on the surviving instance — every remote frame then fails to
  // decrypt and is silently dropped (heard as no/garbled audio). LiveKit's
  // connecting-Room + terminating-worker lifecycle can't survive a synchronous
  // remount, a subtree can't opt out of an ancestor's StrictMode, and the call UI
  // lives at the app root (persists across navigation) — so StrictMode is dropped
  // app-wide, matching the armada reference client. Verified with
  // scripts/drive-voice-audio.mjs (measures decoded remote-audio energy).
  root.render(
    <EventStoreProvider eventStore={eventStore}>
      <AccountsProvider manager={accounts}>
        <BrowserRouter>
          <App />
          <MessagesNotice />
          <Toaster />
        </BrowserRouter>
      </AccountsProvider>
    </EventStoreProvider>,
  );
}

/**
 * Hands storage over to another tab: stop the clients, wait for their writes to settle and storage to close through
 * the same account-resource barrier sign-out uses, then close the SQLite connections. The page reloads afterwards.
 */
export async function shutdown(timeoutMs = 10_000) {
  const closing = [stopConcord()];
  stopMessages();
  for (const account of accounts.accounts) closing.push(retireAccountResources(account.pubkey));
  const results = await Promise.race([
    Promise.allSettled(closing),
    new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), timeoutMs)),
  ]);
  if (results === "timeout") console.warn("Account storage did not close in time; handing over anyway");
  else for (const result of results) if (result.status === "rejected") console.warn("Could not close account storage", result.reason);
  // Terminating the worker without this would be crash-equivalent: the WAL would still recover on the next open.
  await shutdownSqlite();
}
