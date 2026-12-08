/**
 * Runs scripts/epub-body-cap.ts through esbuild the way the repo's other
 * node-only tests do.
 *
 * Run: npm run test:epub-body-cap
 */
import path from "node:path";
import { pathToFileURL } from "node:url";

const esbuild = (await import("esbuild")).default ?? (await import("esbuild"));
const BUILD_DIR = ".epub-body-cap-build";

await esbuild.build({
  entryPoints: ["scripts/epub-body-cap.ts"],
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node20",
  outfile: path.join(BUILD_DIR, "epub-body-cap.mjs"),
  logLevel: "silent",
});

await import(pathToFileURL(path.resolve(BUILD_DIR, "epub-body-cap.mjs")).href);
