/**
 * Runs scripts/epub-remote-resources.ts through esbuild the way the repo's other
 * node-only tests do.
 *
 * Run: npm run test:epub-remote-resources
 */
import path from "node:path";
import { pathToFileURL } from "node:url";

const esbuild = (await import("esbuild")).default ?? (await import("esbuild"));
const BUILD_DIR = ".epub-remote-resources-build";

await esbuild.build({
  entryPoints: ["scripts/epub-remote-resources.ts"],
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node20",
  outfile: path.join(BUILD_DIR, "epub-remote-resources.mjs"),
  logLevel: "silent",
});

await import(pathToFileURL(path.resolve(BUILD_DIR, "epub-remote-resources.mjs")).href);
