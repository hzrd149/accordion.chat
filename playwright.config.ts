import { defineConfig, devices } from "@playwright/test";

// Performance runs of the real app against live relays (see perf/README.md).
// Serves a production build with the test driver (VITE_TEST_DRIVER=1) built in,
// into dist-perf-<port>/ so it never mixes with the deployable dist/.
const port = Number(process.env.PERF_PORT ?? 4317);

export default defineConfig({
  testDir: "perf",
  outputDir: "test-results/perf-artifacts",
  workers: 1,
  fullyParallel: false,
  retries: 0,
  timeout: 30 * 60_000,
  reporter: [["list"]],
  use: {
    ...devices["Desktop Chrome"],
    baseURL: `http://localhost:${port}`,
    viewport: { width: 1280, height: 900 },
    trace: "off",
  },
  webServer: {
    command: `VITE_TEST_DRIVER=1 pnpm exec vite build --outDir dist-perf-${port} && pnpm exec vite preview --outDir dist-perf-${port} --port ${port} --strictPort`,
    url: `http://localhost:${port}`,
    reuseExistingServer: true,
    timeout: 300_000,
  },
});
