import { cloudflareTest } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      miniflare: {
        compatibilityDate: "2026-07-05",
        d1Databases: ["VC_STATUS_DB"],
        bindings: {
          // Replaced per-test with a real generated key; this is only a default.
          VC_SIGNING_KEY: "{}",
        },
      },
    }),
  ],
  test: {
    name: "@dwk/vc",
    // No real network in tests: see test/no-network.ts at the repo root.
    setupFiles: ["../../test/no-network.ts"],
  },
});
