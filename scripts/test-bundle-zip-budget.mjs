/**
 * Runs scripts/bundle-zip-budget.ts through esbuild the way the repo's other
 * node-only tests do.
 *
 * Run: npm run test:bundle-zip-budget
 */
import path from "node:path";
import { pathToFileURL } from "node:url";

const esbuild = (await import("esbuild")).default ?? (await import("esbuild"));
const BUILD_DIR = ".bundle-zip-budget-build";

await esbuild.build({
  entryPoints: ["scripts/bundle-zip-budget.ts"],
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node20",
  outfile: path.join(BUILD_DIR, "bundle-zip-budget.mjs"),
  logLevel: "silent",
});

await import(pathToFileURL(path.resolve(BUILD_DIR, "bundle-zip-budget.mjs")).href);
