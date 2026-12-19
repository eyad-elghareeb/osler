/**
 * Runs scripts/bundle-paths.ts through esbuild the way the repo's other
 * node-only tests do.
 *
 * Run: npm run test:bundle-paths
 */
import path from "node:path";
import { pathToFileURL } from "node:url";

const esbuild = (await import("esbuild")).default ?? (await import("esbuild"));
const BUILD_DIR = ".bundle-paths-build";

await esbuild.build({
  entryPoints: ["scripts/bundle-paths.ts"],
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node20",
  outfile: path.join(BUILD_DIR, "bundle-paths.mjs"),
  logLevel: "silent",
});

await import(pathToFileURL(path.resolve(BUILD_DIR, "bundle-paths.mjs")).href);
