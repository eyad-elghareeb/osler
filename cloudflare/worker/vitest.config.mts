import { existsSync } from "node:fs";
import { cloudflareTest } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

// Live instances bind real service bindings (e.g. the EMAIL relay) that the
// vitest pool-workers runtime cannot resolve without a matching auxiliary
// worker, so their tests must run against a test-scoped wrangler config
// (wrangler.vitest.toml) with those bindings commented out. Fresh instances
// running the stock template wrangler.toml need nothing special: the file
// falls back to the deployed config when the test-scoped copy is absent.
const wranglerToml = existsSync("./wrangler.vitest.toml") ? "./wrangler.vitest.toml" : "./wrangler.toml";

export default defineConfig({
  plugins: [
    // vitest-pool-workers ≥0.22 (vitest 4) exposes the Workers runtime as a
    // plugin instead of test.poolOptions.workers.
    cloudflareTest({
      wrangler: { configPath: wranglerToml },
    }),
  ],
  test: {
    include: ["src/__tests__/**/*.test.ts"],
  },
});
