/**
 * Entry point and single-tab gate. Nothing that opens storage is imported here: the app module loads only after this
 * tab holds the active-tab lock (see services/tab-lock.ts).
 */
import { createRoot } from "react-dom/client";
import { browserTabLock } from "./services/tab-lock";
import { TabNotice } from "./components/TabNotice";
import "./index.css";

const root = createRoot(document.getElementById("root")!);
let app: Promise<typeof import("./boot")> | undefined;

const lock = browserTabLock(async () => {
  // A hand-over requested while the app is still loading waits for it, so nothing opens storage afterwards.
  if (app) await (await app).shutdown();
});

lock.state$.subscribe((state) => {
  if (state === "blocked") root.render(<TabNotice onUseHere={lock.useHere} />);
  else if (state === "yielding") root.render(<TabNotice busy />);
  // Module state (clients, caches, workers) is discarded with the page; the reload waits in line as a blocked tab.
  else if (state === "yielded") location.reload();
});

void lock.start().then(() => {
  app = import("./boot");
  return app.then(({ boot }) => boot(root));
});
