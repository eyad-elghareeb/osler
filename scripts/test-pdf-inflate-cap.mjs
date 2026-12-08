/**
 * Runs scripts/pdf-inflate-cap.ts through esbuild the way the repo's other
 * node-only tests do: the parser is TypeScript with browser-safe imports, so
 * bundle it to CJS and run it.
 *
 * Run: npm run test:pdf-inflate-cap
 */
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);
const esbuild = (await import("esbuild")).default ?? (await import("esbuild"));
const BUILD_DIR = ".pdf-inflate-cap-build";

await esbuild.build({
  entryPoints: ["scripts/pdf-inflate-cap.ts"],
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node20",
  outfile: path.join(BUILD_DIR, "pdf-inflate-cap.mjs"),
  logLevel: "silent",
  external: [],
});

await import(pathToFileURL(path.resolve(BUILD_DIR, "pdf-inflate-cap.mjs")).href);
