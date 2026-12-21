#!/usr/bin/env node
/**
 * Fail when an upload limit is written twice.
 *
 * Two checks, because the copy can appear in two ways and both already did:
 *
 *   1. The generated client copy drifted from the Worker's numbers (someone
 *      edited one side and did not run `npm run gen:upload-limits`).
 *   2. A client module hand-wrote a megabyte-scale byte literal instead of
 *      importing it. That is how the client came to know the part size but not
 *      the assembled ceiling: the ceiling was never copied, so a file over it
 *      uploaded every part and was refused at `complete` - after the wait.
 *
 * The literal check reads the client's upload surfaces only, because a
 * megabyte constant in a rendering module (an image preview buffer) is a
 * different fact, not a copy of this one.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { SOURCE, TS_OUT, render } from "./gen-upload-limits.mjs";

const root = fileURLToPath(new URL("..", import.meta.url)).replace(/[\\/]$/, "");
const failures = [];

// 1. Drift.
const onDisk = readFileSync(TS_OUT, "utf8");
if (onDisk !== render()) {
  failures.push(
    `${relative(root, TS_OUT)} does not match ${relative(root, SOURCE)} - run \`npm run gen:upload-limits\``,
  );
}

// 2. A hand-written megabyte literal in the upload path.
// The client's upload path only. src/lib/osler has its own byte ceilings for
// local storage and peer sync, which are different facts, not copies of these.
const CLIENT_DIRS = ["src/components/osler/admin/admin-api"];
/** Client-only policy, not a copy of a server number: below this size one
 *  request with a data-URI body beats a multipart round trip. */
const CLIENT_OWN = /MULTIPART_THRESHOLD_BYTES/;
// Only the explicit byte expression. A bare large number is a TTL, a colour or
// a count far more often than it is a byte ceiling, and flagging those made
// this check useless the first time it ran.
const BYTES = /\b(\d[\d_]*)\s*\*\s*1024\s*\*\s*1024\b/g;
const ALLOW = new Set(["upload-limits.generated.ts"]);

function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walk(path, out);
    else if (/\.(ts|tsx)$/.test(entry.name) && !ALLOW.has(entry.name)) out.push(path);
  }
  return out;
}

for (const dir of CLIENT_DIRS) {
  for (const file of walk(join(root, dir))) {
    const source = readFileSync(file, "utf8");
    const lines = source.split("\n");
    lines.forEach((line, index) => {
      if (/^\s*(\*|\/\/)/.test(line)) return; // prose may quote a number
      if (CLIENT_OWN.test(line)) return;
      BYTES.lastIndex = 0;
      const hit = BYTES.exec(line);
      if (!hit) return;
      const bytes = Number(hit[1].replace(/_/g, "")) * 1024 * 1024;
      if (bytes < 1024 * 1024) return;
      failures.push(`${relative(root, file)}:${index + 1} writes ${bytes} bytes by hand - import it from upload-limits`);
    });
  }
}

if (failures.length) {
  console.error(`audit:upload-limits - FAILED (${failures.length})`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("audit:upload-limits - one copy of every upload limit, and the client's copy is in step");
