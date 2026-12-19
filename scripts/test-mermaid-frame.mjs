#!/usr/bin/env node
/**
 * The diagram engine lives in exactly one place: the sandboxed frame.
 *
 * Run by `prebuild`. Fails when:
 *   - anything under src/ imports mermaid again (that import is what forced
 *     'unsafe-eval' on the whole app, and it would silently come back);
 *   - the frame's two files are missing or the driver no longer speaks the
 *     protocol the client helper expects;
 *   - the client helper stops checking `event.source`, or stops sanitising the
 *     SVG it receives;
 *   - a preview surface stops going through the helper.
 */
import { readFileSync, existsSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
let failures = 0;
function check(ok, label, detail = "") {
  if (ok) console.log(`OK  - ${label}`);
  else {
    failures += 1;
    console.error(`FAIL - ${label}${detail ? `\n       ${detail}` : ""}`);
  }
}

/** Every .ts/.tsx file under src/. */
function walk(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) walk(full, out);
    else if (/\.(ts|tsx)$/.test(entry)) out.push(full);
  }
  return out;
}

const sources = walk(join(root, "src"));
const mermaidImporters = sources.filter((file) => {
  const text = readFileSync(file, "utf8");
  return /from\s+["']mermaid["']|import\(\s*["']mermaid["']\s*\)/.test(text);
});
check(
  mermaidImporters.length === 0,
  "nothing under src/ imports mermaid (it belongs in the sandboxed frame)",
  mermaidImporters.map((f) => relative(root, f)).join(", "),
);

const helperPath = join(root, "src/lib/osler/mermaid-frame.ts");
check(existsSync(helperPath), "the frame client helper exists");
if (existsSync(helperPath)) {
  const helper = readFileSync(helperPath, "utf8");
  check(helper.includes("event.source !== created.iframe.contentWindow"), "the helper checks the answer's source");
  check(helper.includes("sanitizeMermaidSvg(answer.svg)"), "the helper sanitises the SVG before returning it");
  check(helper.includes('MERMAID_FRAME_PATH = "/mermaid-frame.html"'), "the helper points at the frame document");
  check(/setTimeout\(/.test(helper), "the helper times out instead of hanging a preview");
}

const frameHtml = join(root, "public/mermaid-frame.html");
check(existsSync(frameHtml), "the frame document exists");
if (existsSync(frameHtml)) {
  const html = readFileSync(frameHtml, "utf8");
  check(html.includes("/vendor/mermaid.min.js"), "it loads the engine from the vendored path");
  check(html.includes("/vendor/mermaid-frame.js"), "and its driver from a file, so the frame needs no 'unsafe-inline'");
}

const driver = join(root, "public/vendor/mermaid-frame.js");
check(existsSync(driver), "the frame driver exists");
if (existsSync(driver)) {
  const js = readFileSync(driver, "utf8");
  for (const token of ["mermaid-render", "mermaid-rendered", "mermaid-error", "mermaid-ready"]) {
    check(js.includes(token), `the driver speaks "${token}"`);
  }
  check(js.includes("securityLevel: \"strict\""), "and renders with mermaid's strict security level");
}

const previews = [
  "src/components/osler/admin/editors/mermaid-editor.tsx",
  "src/components/osler/admin/editors/markdown-preview.tsx",
];
for (const rel of previews) {
  const text = readFileSync(join(root, rel), "utf8");
  check(text.includes("renderMermaidInFrame"), `${rel} renders through the frame`);
}

// The vendored engine is generated at build time; its absence is fine here
// (prebuild runs before the copy in a clean checkout) but a stale copy that is
// too small to be mermaid would break every diagram, so check it if present.
const vendored = join(root, "public/vendor/mermaid.min.js");
if (existsSync(vendored)) {
  check(statSync(vendored).size > 1_000_000, "the vendored mermaid bundle is a real bundle");
} else {
  console.log("note - public/vendor/mermaid.min.js is not copied yet (scripts/copy-mermaid-vendor.mjs runs in `build`)");
}

if (failures) {
  console.error(`\ntest-mermaid-frame: ${failures} failure(s)`);
  process.exit(1);
}
console.log("test-mermaid-frame: all assertions hold");
