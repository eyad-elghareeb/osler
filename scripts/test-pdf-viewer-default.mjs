#!/usr/bin/env node
/**
 * The reader is the surface for everyone: `npm run test:pdf-viewer-default`.
 *
 * Two rules, both of which a student would feel immediately:
 *
 *  1. Opening a PDF mounts the reader, with no experiment to switch on first.
 *     The experimental mechanism still exists for future features; the PDF
 *     surface just does not consult it.
 *  2. A document the reader cannot open must not leave someone on an error
 *     page. The reader reports the failure and the surface falls back to a
 *     way they can still reach their file: the browser's own viewer in an
 *     iframe on a desktop, an open/download pair on a phone.
 *
 * The test reads the real components rather than a copy of them, so it fails
 * if either rule is edited out.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");

const failures = [];
const check = (pass, label, detail = "") => {
  if (!pass) failures.push(`${label}${detail ? `: ${detail}` : ""}`);
  console.log(`${pass ? "PASS" : "FAIL"}  ${label}${detail ? `  (${detail})` : ""}`);
};

const viewer = readFileSync(join(root, "src/components/osler/pdf-viewer.tsx"), "utf8");
const reader = readFileSync(join(root, "src/components/osler/pdf-reader/pdf-reader.tsx"), "utf8");

/** Strip comments so a rule that only survives in prose does not pass. */
const code = (text) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
const viewerCode = code(viewer);
const readerCode = code(reader);

// ── 1. No experiment gates the reader ──
check(
  !/isExperimentalOn/.test(viewerCode),
  "the PDF surface does not consult the experimental flag",
  /isExperimentalOn/.test(viewerCode) ? "isExperimentalOn is still in pdf-viewer.tsx" : "",
);
check(
  !/osler-experimental|experimental/i.test(viewerCode),
  "and nothing else experimental decides what it mounts",
);
check(
  /<PdfReader/.test(viewerCode),
  "the reader is mounted directly",
);
check(
  /onFailed=\{/.test(viewerCode),
  "and it is told what to do when a document will not open",
);

// ── 2. A failure falls back to a way the file can still be read ──
check(
  /useState/.test(viewerCode) && /if \(!failed\)/.test(viewerCode),
  "a failure flips the surface off the reader",
  /if \(!failed\)/.test(viewerCode) ? "" : "no failed-state branch found",
);
check(
  /useIsMobile/.test(viewerCode),
  "the fallback knows which device it is on",
);
check(
  /<iframe[\s\S]*?src=\{url\}/.test(viewerCode),
  "a desktop falls back to the browser's own PDF viewer",
);
check(
  /target="_blank"/.test(viewerCode) && /download/.test(viewerCode),
  "a phone gets an open button and a download button",
);

// ── The reader side of the contract ──
check(
  /onFailed\?: \(\) => void/.test(readerCode),
  "the reader accepts an onFailed callback",
);
check(
  /onFailedRef\.current\?\.\(\)/.test(readerCode),
  "and calls it when the document fails to open",
);
check(
  /onFailedRef\.current = onFailed/.test(readerCode),
  "through a ref, so a new callback identity does not re-boot the document",
);

if (failures.length) {
  console.error(`test-pdf-viewer-default: ${failures.length} failure(s)`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("test-pdf-viewer-default: all checks passed");
