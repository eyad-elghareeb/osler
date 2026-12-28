#!/usr/bin/env node
/**
 * Import a resource bundle (manifest.json + SQLite) into a D1 question bank.
 *
 *   node tools/import-bundle.mjs <bundle-dir> --bank <bankId> [--api <base>] [--token <bearer>] [--dry-run]
 *
 * Why the parse happens here and not in the Worker: a Worker cannot open a
 * SQLite file, and the browser would need a wasm SQLite build shipped to every
 * admin. Node 22 carries `node:sqlite`, so this reads the bundle with no
 * dependency at all - nothing to licence, nothing to bundle - and drives the
 * existing backfill API (`backfill/preview` then `backfill/apply` with the
 * signature the preview returned). The plan, the duplicate rules, the refusals
 * and the confirm-before-write are therefore the ones already tested, not a
 * second implementation that could drift.
 *
 * The bundle's own numbers are read but never invented: a zero count is absent
 * (see src/lib/osler/banks/bundle.ts), and the import says which numbers the
 * bundle did not carry.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { readBundleRows } from "./bundle-rows.mjs";

function arg(name, fallback = null) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const dir = process.argv[2];
const bankId = arg("bank");
const api = arg("api", process.env.OSLER_API_BASE ?? "");
const token = arg("token", process.env.OSLER_TOKEN ?? "");
const dryRun = process.argv.includes("--dry-run");

if (!dir || !bankId) {
  console.error("usage: node tools/import-bundle.mjs <bundle-dir> --bank <bankId> [--api <base>] [--token <bearer>] [--dry-run]");
  process.exit(2);
}

const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
const rows = readBundleRows(dir, manifest);

// The mapper is TypeScript and shared with the app; bundle it on the fly so the
// importer and the tests run the same code.
const { readBundle } = await import("../out/bundle-mapper.mjs").catch(() => ({}));
if (typeof readBundle !== "function") {
  console.error("build the mapper first: npm run build:bundle-mapper");
  process.exit(2);
}

const result = readBundle(manifest, rows);
const report = {
  bundle: result.source,
  questionsInBundle: rows.questions.length,
  answersInBundle: rows.answers.length,
  mapped: result.questions.length,
  refused: result.refused,
  absentFromBundle: result.absent,
};

if (dryRun || !api) {
  console.log(JSON.stringify({ ...report, mode: "dry-run" }, null, 2));
  process.exit(result.refused.length ? 0 : 0);
}

const headers = { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) };
const body = {
  source: {
    kind: "questions",
    label: result.source.resourceId || manifest.resourceId,
    platform: result.source.publisher || "bundle",
    fileName: dir,
    format: "bundle-dir",
    questions: result.questions,
  },
};

const previewRes = await fetch(`${api}/v1/admin/question-banks/${encodeURIComponent(bankId)}/backfill/preview`, {
  method: "POST",
  headers,
  body: JSON.stringify(body),
});
if (!previewRes.ok) {
  console.error(`preview failed: ${previewRes.status} ${await previewRes.text()}`);
  process.exit(1);
}
const { preview } = await previewRes.json();

const applyRes = await fetch(`${api}/v1/admin/question-banks/${encodeURIComponent(bankId)}/backfill/apply`, {
  method: "POST",
  headers,
  body: JSON.stringify({ ...body, signature: preview.signature }),
});
if (!applyRes.ok) {
  console.error(`apply failed: ${applyRes.status} ${await applyRes.text()}`);
  process.exit(1);
}
const { applied } = await applyRes.json();

console.log(JSON.stringify({ ...report, mode: "imported", preview: { insert: preview.insert, skipped: preview.skipped, failed: preview.failed }, applied }, null, 2));
