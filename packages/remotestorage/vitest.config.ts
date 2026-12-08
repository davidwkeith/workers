import { cloudflareTest } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      main: "./src/test-harness.ts",
      miniflare: {
        compatibilityDate: "2026-07-05",
        durableObjects: {
          STORAGE: { className: "RemoteStorageObject", useSQLite: true },
        },
        r2Buckets: ["BLOBS"],
        d1Databases: ["GC_DB"],
      },
    }),
  ],
  test: {
    name: "@dwk/remotestorage",
    // No real network in tests: see test/no-network.ts at the repo root.
    setupFiles: ["../../test/no-network.ts"],
  },
});
