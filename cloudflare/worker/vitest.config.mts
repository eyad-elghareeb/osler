import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { cloudflareTest } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

// Some worker tests load app modules (src/lib/osler/*), and the app imports its
// own files through the "@/..." alias that tsconfig maps to ./src. Wrangler and
// next honour that mapping; Vitest does not, so a test that reaches one of those
// modules fails with "Cannot find package '@/lib/osler/local'". The alias is
// declared here for the same reason the app declares it in tsconfig: it is the
// same source tree.
const here = dirname(fileURLToPath(import.meta.url));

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
  resolve: {
    alias: { "@": resolve(here, "../../src") },
  },
  test: {
    include: ["src/__tests__/**/*.test.ts"],
  },
});
