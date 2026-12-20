#!/usr/bin/env node
/**
 * Client ceilings that exist because of a Worker limit.
 *
 * The admin panel refuses an upload before it starts, or chunks an import, using
 * numbers that are only correct while the Worker's numbers stay where they are.
 * A comment saying "matches the server" is not a check: the pair that this file
 * was written for is `bundle.ts` (already tied by audit-bundle-roundtrip.mjs) and
 * the four in `use-content-actions.ts`, where the 7 MB import chunk exists purely
 * to stay under a 12 MB request cap that lives in index.ts.
 *
 * Two kinds of assertion, because the relationships are two kinds:
 *
 *   EQUAL   the two numbers are the same fact (a per-asset cap both sides
 *           enforce), so a change to one is a change to both.
 *   UNDER   the client's number must stay below the Worker's, with room for the
 *           envelope around the payload. Equality here would be wrong: a 12 MB
 *           chunk inside a 12 MB body cap is a request that always 413s.
 *
 * A client constant with no Worker counterpart is printed, not asserted. It is a
 * budget the browser chooses (a zip export, a preview decode), and pretending it
 * is tied to the server would be the kind of check that teaches people to ignore
 * the output.
 *
 * Wired into `npm run prebuild`, so CI runs it on every build.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readWorkerSources } from "./worker-sources.mjs";

const root = fileURLToPath(new URL("..", import.meta.url)).replace(/[\\/]$/, "");
const read = (p) => readFileSync(join(root, p), "utf8");

const failures = [];
const unpaired = [];

/** A named constant's integer value, from either language's spelling. */
function constant(source, name, file) {
  const m = source.match(new RegExp(`(?:const|export const)\\s+${name}\\s*(?::[^=]+)?=\\s*([0-9_* ]+);`));
  if (!m) {
    failures.push(`${file}: no constant named ${name} — if it was renamed, update this audit`);
    return NaN;
  }
  const expr = m[1].replace(/_/g, "").trim();
  // `100 * 1024 * 1024` is as literal as `104_857_600`; anything else (a call, a
  // reference) is not a number this audit can read.
  if (!/^[0-9* ]+$/.test(expr)) {
    failures.push(`${file}: ${name} is defined as an expression this audit cannot read: ${expr}`);
    return NaN;
  }
  return expr.split("*").reduce((a, part) => a * Number(part.trim()), 1);
}

/** A number written in prose, e.g. "past ~12 MB" or "the 27 MB body cap". */
function prose(source, pattern, file, what) {
  const m = source.match(pattern);
  if (!m) {
    failures.push(`${file}: could not find ${what} — if the sentence changed, update this audit`);
    return NaN;
  }
  return Number(m[1].replace(/_/g, ""));
}

const MB = 1_000_000;

/* ── The Worker's numbers ────────────────────────────────────────────────── */

const workerIndex = readWorkerSources();
const r2keys = read("cloudflare/worker/src/r2-keys.ts");

const importBodyCap = prose(workerIndex, /readJsonBody\(request,\s*([0-9_]+)\)/, "cloudflare/worker/src/index.ts", "the import route's body cap");
const importPacksCap = prose(workerIndex, /packs must be an array of 1-([0-9]+)/, "cloudflare/worker/src/index.ts", "the import route's per-call pack cap");
const gzipBodyCap = constant(workerIndex, "MAX_GZIP_BODY_BYTES", "cloudflare/worker/src/index.ts");
const assetFileCap = constant(r2keys, "ROUNDTRIP_ASSET_FILE_BYTES", "cloudflare/worker/src/r2-keys.ts");

/* ── The client's numbers ────────────────────────────────────────────────── */

const actions = read("src/components/osler/admin/content-studio/use-content-actions.ts");
const videoUpload = read("src/components/osler/admin/editors/video-upload.ts");
const contentEditorKeys = read("src/components/osler/admin/content-editor/keys.ts");

const importChunkBytes = constant(actions, "IMPORT_CHUNK_BYTES", "use-content-actions.ts");
const importChunkPacks = constant(actions, "IMPORT_CHUNK_PACKS", "use-content-actions.ts");
const exportImageBytes = constant(actions, "EXPORT_IMAGE_FILE_BYTES", "use-content-actions.ts");

/* ── EQUAL: one fact, two files ──────────────────────────────────────────── */

if (exportImageBytes !== assetFileCap) {
  failures.push(
    `EXPORT_IMAGE_FILE_BYTES (${exportImageBytes}) != ROUNDTRIP_ASSET_FILE_BYTES (${assetFileCap}): ` +
      `the export zip and the import round-trip enforce the same per-asset cap, and an image that exports must import`,
  );
}

if (importChunkPacks !== importPacksCap) {
  failures.push(
    `IMPORT_CHUNK_PACKS (${importChunkPacks}) != the Worker's per-call cap (${importPacksCap}): ` +
      `the client would chunk at a size the import route refuses, or waste a round trip under it`,
  );
}

/* ── UNDER: the client stays below the Worker, with envelope room ────────── */

// The import body carries the packs plus their data-URI images, so a chunk at
// the body cap would be a request that can only fail. A megabyte of headroom is
// the smallest that is obviously not an accident.
const headroom = importBodyCap - importChunkBytes;
if (!(importChunkBytes < importBodyCap) || headroom < MB) {
  failures.push(
    `IMPORT_CHUNK_BYTES (${importChunkBytes}) must sit at least 1 MB under the import body cap (${importBodyCap}); ` +
      `headroom is ${headroom}. At the cap, the envelope alone makes every import 413`,
  );
}

// The video uploader warns above a size and states the body cap it is staying
// under. Both numbers are in comments in that file, so both are read from there.
// Both prose numbers are in MB and the Worker's cap is in bytes, so the
// warning threshold is converted before the comparison. Without the conversion
// the check reads `24 < 27_000_000`, which is true for any whole number of MB a
// person would ever type and can never fail — the one assertion here whose whole
// job is to catch a warning that drifted past the cap.
const videoWarnMb = prose(videoUpload, /files > ([0-9]+) MB/, "video-upload.ts", "the warning threshold");
const videoWarnBytes = videoWarnMb * MB;
const videoClaimedCap = prose(videoUpload, /([0-9]+) MB (?:JSON|gzip) body cap/, "video-upload.ts", "the body cap it names");
if (!(videoWarnBytes < gzipBodyCap)) {
  failures.push(
    `video-upload.ts warns at ${videoWarnMb} MB but the Worker's gzip body cap is ${gzipBodyCap / MB} MB (${gzipBodyCap} bytes): ` +
      `the warning fires at or after the size that is already refused`,
  );
}
if (videoClaimedCap !== gzipBodyCap / MB) {
  failures.push(
    `video-upload.ts says the body cap is ~${videoClaimedCap} MB; the Worker's MAX_GZIP_BODY_BYTES is ${gzipBodyCap} (${gzipBodyCap / MB} MB). ` +
      `The prose is what a future reader trusts, so it has to be the real number`,
  );
}

/* ── No counterpart: printed, not asserted ───────────────────────────────── */

for (const [name, source, file, why] of [
  ["FOLDER_MAX_BYTES", actions, "use-content-actions.ts", "zip export budget, built in the browser"],
  ["FOLDER_MAX_FILE_BYTES", actions, "use-content-actions.ts", "zip export budget, built in the browser"],
  ["DRAFT_PREVIEW_MAX_BYTES", contentEditorKeys, "content-editor/keys.ts", "base64 decode budget for a preview"],
  ["ARTIFACT_REPLACE_MAX_BYTES", contentEditorKeys, "content-editor/keys.ts", "upload-file has no per-file cap of its own"],
]) {
  const value = constant(source, name, file);
  if (!Number.isNaN(value)) unpaired.push(`${name} = ${value.toLocaleString("en-US")} (${why})`);
}

if (unpaired.length) {
  console.log("audit:caps — client budgets with no Worker counterpart (not asserted):");
  for (const line of unpaired) console.log(`  · ${line}`);
}

if (failures.length) {
  console.error("\naudit:caps - FAILED\n");
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(
  `OK  - import chunk ${importChunkBytes.toLocaleString("en-US")} < body cap ${importBodyCap.toLocaleString("en-US")}, ` +
    `${importChunkPacks} packs per call, per-asset cap ${assetFileCap.toLocaleString("en-US")} on both sides, ` +
    `video warns at ${videoWarnMb} MB under the ${gzipBodyCap / MB} MB gzip body cap`,
);
