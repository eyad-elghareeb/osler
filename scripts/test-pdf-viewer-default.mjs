#!/usr/bin/env node
/**
 * The reader is the surface for everyone: `npm run test:pdf-viewer-default`.
 *
 * Osler's own pdf.js reader mounts directly, with no experiment to switch
 * on and no foreign engine in front of it. EmbedPDF was removed by Eyad's
 * decision after it failed live on iPad Safari (its WASM/worker never
 * started under the deployed CSP and the surface silently fell back), so
 * this test also pins its absence: no import, no dependency, no bridge.
 * A document the reader cannot open still drops to a way the student can
 * reach their file: the browser's viewer on desktop, open/download on a
 * phone.
 */
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const failures = [];
const check = (pass, label, detail = "") => {
  if (!pass) failures.push(`${label}${detail ? `: ${detail}` : ""}`);
  console.log(`${pass ? "PASS" : "FAIL"}  ${label}${detail ? `  (${detail})` : ""}`);
};
const read = (p) => readFileSync(join(root, p), "utf8");
const code = (text) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
const viewerCode = code(read("src/components/osler/pdf-viewer.tsx"));
const readerCode = code(read("src/components/osler/pdf-reader/pdf-reader.tsx"));
const pkg = JSON.parse(read("package.json"));

check(!/isExperimentalOn|experimental/i.test(viewerCode), "no experiment gates the reader");
check(/<PdfReader/.test(viewerCode), "the pdf.js reader is mounted directly, as the default");
check(/onFailed=\{/.test(viewerCode), "and it is told what to do when a document will not open");
check(/useState/.test(viewerCode) && /if \(!failed\)/.test(viewerCode), "a failure flips the surface off the reader");
check(/useIsMobile/.test(viewerCode), "the fallback knows which device it is on");
check(/<iframe[\s\S]*?src=\{url\}/.test(viewerCode), "a desktop falls back to the browser's own PDF viewer");
check(/target="_blank"/.test(viewerCode) && /download/.test(viewerCode), "a phone gets an open button and a download button");
check(/onFailed\?: \(\) => void/.test(readerCode), "the reader accepts an onFailed callback");
check(/onFailedRef\.current\?\.\(\)/.test(readerCode), "and calls it when the document fails to open");
check(/annotationsStore/.test(readerCode), "marks are wired to the Osler annotation store");

check(!/embedpdf/i.test(viewerCode + readerCode), "no EmbedPDF import survives in the surface");
check(!pkg.dependencies?.["@embedpdf/viewer-react"], "the EmbedPDF dependency is gone");
check(!existsSync(join(root, "src/components/osler/pdf-reader/embedpdf-reader.tsx")), "the EmbedPDF reader component is gone");
check(!existsSync(join(root, "src/lib/osler/embedpdf-bridge.ts")), "the EmbedPDF bridge is gone");

if (failures.length) {
  console.error(`test-pdf-viewer-default: ${failures.length} failure(s)`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("test-pdf-viewer-default: all checks passed");
