import { cloudflareTest } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      miniflare: {
        compatibilityDate: "2026-07-05",
        d1Databases: ["WEBMENTION_INBOX"],
      },
    }),
  ],
  test: {
    name: "@dwk/webmention",
    // No real network in tests: see test/no-network.ts at the repo root.
    setupFiles: ["../../test/no-network.ts"],
  },
});
