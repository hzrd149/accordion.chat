# Channel performance runs

Playwright runs of the real app (production build with the test driver,
`VITE_TEST_DRIVER=1`) in Chromium against live relays and the dev community's
`#spam` channel.

```
pnpm perf                                   # 5 runs (PERF_RUNS)
PERF_RUNS=1 pnpm perf                       # one run
PERF_BLOCK_RELAY=wss://relay.example/ pnpm perf   # one relay accepts but never answers
node perf/summarize.mjs                     # distributions from test-results/perf/results.ndjson
```

Each run uses a fresh browser profile and signs in through `window.__accordionTest`
(`src/services/test-driver.ts`) with the key in `PERF_SIGNER_FILE` (a Concord CLI
`signer.json`; default the Bellows agent's). The key is never logged or written out.

Measured per run: cold first message (from sign-in, empty IndexedDB), history paging
(`loadOlder` until the local start, stalls over 2 s flagged), and warm first message
(page load with the populated database).

A first message or page slower than `PERF_HANG_MS` (60 s) writes
`test-results/perf/hangs/<label>.json` (pager pages with provisional/settled emission
counts, SDK sync status, per-relay open REQs and AUTH, 5 s samples) and the full
console log beside it, with `applesauce:concord*` debug logging on.
