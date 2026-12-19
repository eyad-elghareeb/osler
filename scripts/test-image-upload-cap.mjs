/**
 * Runs scripts/image-upload-cap.ts through esbuild the way the repo's other
 * node-only tests do.
 *
 * Run: npm run test:image-upload-cap
 */
import path from "node:path";
import { pathToFileURL } from "node:url";

const esbuild = (await import("esbuild")).default ?? (await import("esbuild"));
const BUILD_DIR = ".image-upload-cap-build";

await esbuild.build({
  entryPoints: ["scripts/image-upload-cap.ts"],
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node20",
  outfile: path.join(BUILD_DIR, "image-upload-cap.mjs"),
  logLevel: "silent",
});

await import(pathToFileURL(path.resolve(BUILD_DIR, "image-upload-cap.mjs")).href);
