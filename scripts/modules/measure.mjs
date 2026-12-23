#!/usr/bin/env node
/**
 * Per-module byte delta.
 *
 * The rule this enforces: a module earns its place only if leaving it out makes
 * the bundle SMALLER. A module that is imported unconditionally by anything
 * removes nothing when it is "off" — it is a config flag wearing a module's
 * clothes, and shipping it as a switch is a lie that gets discovered later.
 *
 * HOW IT MEASURES
 *  1. Bundle the worker entry once with esbuild, minified, and record the size.
 *  2. For each module, bundle again with that module's entry aliased to an
 *     empty stub. The difference is what the module actually contributes to
 *     the graph.
 *  3. If aliasing the entry does not shrink the bundle, the module's code is
 *     still reachable — usually because core imports it directly. That is a
 *     delta of 0 and it is a FAILURE, not a rounding error.
 *
 * WHAT IT CANNOT DO YET
 * Today every candidate module's code is imported straight from
 * `cloudflare/worker/src/index.ts` (exams, question-banks, search-index,
 * qbank-analysis, ai, mcp all have top-level imports). Stubbing an entry that
 * nothing imports changes nothing, so the honest result for every module today
 * is 0. The script reports `not-split` in that case instead of pretending the
 * module is separable: the refactor that gives each module its own entry is
 * what makes the number real.
 *
 * COST: one esbuild run per module. esbuild is already a devDependency (the
 * service worker build uses it), a Worker bundle is ~1s, so ~21 builds is
 * roughly half a minute in CI. That is cheap enough to gate on.
 *
 * USAGE
 *   node scripts/modules/measure.mjs --entry cloudflare/worker/src/index.ts
 *   node scripts/modules/measure.mjs --entry ... --gate     # exit 1 on any 0
 *   node scripts/modules/measure.mjs --entry ... --json
 */

import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

async function loadEsbuild() {
  try {
    return await import("esbuild");
  } catch {
    return null;
  }
}

async function bundleSize(esbuild, entry, aliases) {
  const result = await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    write: false,
    minify: true,
    format: "esm",
    platform: "neutral",
    target: "es2022",
    metafile: true,
    logLevel: "silent",
    // A Worker bundle: the runtime supplies these, and they are not on disk.
    external: ["cloudflare:*", "node:*", "*.wasm"],
    alias: aliases,
  });
  const bytes = result.outputFiles.reduce((sum, file) => sum + file.contents.byteLength, 0);
  return { bytes, metafile: result.metafile };
}

function stubFile() {
  return resolve(ROOT, "scripts/modules/.empty-module.js");
}

async function main() {
  const args = process.argv.slice(2);
  const entryArg = args.find((a) => a.startsWith("--entry=")) ?? (args.includes("--entry") ? `--entry=${args[args.indexOf("--entry") + 1]}` : null);
  const entry = resolve(ROOT, entryArg ? entryArg.split("=")[1] : "cloudflare/worker/src/index.ts");
  const gate = args.includes("--gate");
  const json = args.includes("--json");

  const { MODULES } = await import("./registry.mjs");

  const esbuild = await loadEsbuild();
  if (!esbuild) {
    console.error("esbuild is not installed. Run `npm ci` (it is a devDependency) and retry.");
    process.exit(2);
  }
  if (!existsSync(entry)) {
    console.error(`entry not found: ${entry}`);
    process.exit(2);
  }

  const base = await bundleSize(esbuild, entry, {});
  const rows = [];
  for (const module of MODULES) {
    const moduleEntry = resolve(ROOT, module.entry);
    if (!existsSync(moduleEntry)) {
      rows.push({ id: module.id, kind: module.kind, status: "not-written", delta: null });
      continue;
    }
    const stubbed = await bundleSize(esbuild, entry, { [moduleEntry]: stubFile() });
    const delta = base.bytes - stubbed.bytes;
    rows.push({ id: module.id, kind: module.kind, status: delta > 0 ? "strips" : "not-split", delta });
  }

  if (json) {
    console.log(JSON.stringify({ entry, baseBytes: base.bytes, rows }, null, 2));
  } else {
    console.log(`entry: ${entry}`);
    console.log(`bundle: ${(base.bytes / 1024).toFixed(1)} KB minified\n`);
    for (const row of rows) {
      const delta = row.delta === null ? "—" : `${(row.delta / 1024).toFixed(1)} KB`;
      console.log(`  ${row.id.padEnd(18)} ${row.kind.padEnd(10)} ${row.status.padEnd(12)} ${delta}`);
    }
    const zeros = rows.filter((r) => r.status === "not-split");
    if (zeros.length) {
      console.log(`\n${zeros.length} module(s) remove nothing when left out: ${zeros.map((r) => r.id).join(", ")}`);
      console.log("Either give them their own entry and stop importing them from core, or demote them to a config flag.");
    }
  }

  if (gate) {
    const failing = rows.filter((r) => r.status === "not-split");
    if (failing.length) process.exit(1);
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(2);
});
