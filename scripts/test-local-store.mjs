/**
 * Runs scripts/local-store.ts through esbuild the way the repo's other
 * node-only tests do.
 *
 * Run: npm run test:local-store
 */
import path from "node:path";
import { pathToFileURL } from "node:url";

const esbuild = (await import("esbuild")).default ?? (await import("esbuild"));
const BUILD_DIR = ".local-store-build";

await esbuild.build({
  entryPoints: ["scripts/local-store.ts"],
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node20",
  outfile: path.join(BUILD_DIR, "local-store.mjs"),
  logLevel: "silent",
});

await import(pathToFileURL(path.resolve(BUILD_DIR, "local-store.mjs")).href);
