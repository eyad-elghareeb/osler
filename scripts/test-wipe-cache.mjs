/**
 * Runs scripts/wipe-cache.ts through esbuild the way the repo's other
 * node-only tests do.
 *
 * Run: npm run test:wipe-cache
 */
import path from "node:path";
import { pathToFileURL } from "node:url";

const esbuild = (await import("esbuild")).default ?? (await import("esbuild"));
const BUILD_DIR = ".wipe-cache-build";

await esbuild.build({
  entryPoints: ["scripts/wipe-cache.ts"],
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node20",
  outfile: path.join(BUILD_DIR, "wipe-cache.mjs"),
  logLevel: "silent",
});

await import(pathToFileURL(path.resolve(BUILD_DIR, "wipe-cache.mjs")).href);
