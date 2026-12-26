#!/usr/bin/env node
/**
 * Proves the full markdown pipeline recovers after a failed dynamic import.
 *
 * Question explanations render through `renderFullMarkdown` (src/lib/osler/
 * markdown-render.ts), whose parser plugins are dynamically imported. Those
 * imports can fail on a flaky connection, a chunk rotated by a deploy under an
 * open tab, or a service-worker race. The pipeline promise used to be memoised
 * with `??=`, so a single rejection was cached for the life of the page: every
 * later explanation silently fell back to the hand-rolled subset, which cannot
 * typeset math or headings and printed `$$…$$` and `###` at the student.
 *
 * The test bundles the real module and renders the same string twice:
 *
 *   1. with the pipeline modules unreachable, so the dynamic imports reject —
 *      the render must fail loudly rather than resolve to the subset;
 *   2. with the modules reachable, so the same promise slot must make a fresh
 *      attempt and produce the real parse (heading element + KaTeX markup).
 *
 * It also pins the plain-text subset: it must not print `$$` or `###`, and the
 * default (no opt-in) must keep them so the Anki exporter and the admin
 * previews still see the authored source.
 *
 * What this does NOT prove: it injects an import failure by resolution, not a
 * browser chunk fetch. See the PR body.
 */

import { build } from "esbuild";
import { mkdtempSync, mkdirSync, symlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const root = process.cwd();
const failures = [];
const checks = [];

function check(name, ok, detail) {
  checks.push({ name, ok });
  if (!ok) failures.push({ name, detail: String(detail ?? "") });
}

// The parser plugins stay external so the bundle imports them for real at run
// time, which is what lets the first attempt fail.
const PIPELINE_MODULES = [
  "unified",
  "remark-parse",
  "remark-gfm",
  "remark-rehype",
  "rehype-raw",
  "rehype-sanitize",
  "rehype-stringify",
  "remark-math",
  "katex",
];

const MARKDOWN = [
  "### Dose-response",
  "",
  "$${P_1 = \\frac{a}{a+c}}$$",
].join("\n");

const dir = mkdtempSync(path.join(tmpdir(), "osler-markdown-retry-"));

try {
  const bundlePath = path.join(dir, "markdown-render.mjs");
  await build({
    stdin: {
      contents: [
        'export { renderFullMarkdown } from "./src/lib/osler/markdown-render";',
        'export { renderRichText } from "./src/lib/osler/richtext";',
      ].join("\n"),
      resolveDir: root,
      loader: "ts",
    },
    outfile: bundlePath,
    bundle: true,
    format: "esm",
    platform: "node",
    external: PIPELINE_MODULES,
    logLevel: "silent",
  });
  const { renderFullMarkdown, renderRichText } = await import(pathToFileURL(bundlePath).href);

  // --- 1. First attempt: the pipeline modules cannot be resolved from the
  // bundle's directory, so every dynamic import rejects.
  let firstError = null;
  let firstHtml = "";
  try {
    firstHtml = await renderFullMarkdown(MARKDOWN, "ebm", "packs/revision-methods");
  } catch (error) {
    firstError = error;
  }
  check(
    "a failed pipeline import rejects instead of resolving to the subset",
    firstError !== null,
    `resolved with ${JSON.stringify(firstHtml.slice(0, 120))}`,
  );
  check(
    "the rejection names the module that failed to load",
    firstError !== null && /unified/.test(String(firstError.message)),
    firstError ? firstError.message : "no error",
  );

  // --- 2. Second attempt: make the modules resolvable, exactly as a later
  // chunk fetch would succeed. The cached rejected promise must not be reused.
  symlinkSync(path.join(root, "node_modules"), path.join(dir, "node_modules"), "dir");
  const secondHtml = await renderFullMarkdown(MARKDOWN, "ebm", "packs/revision-methods");
  check(
    "the retry renders the full pipeline (heading element)",
    /<h3[ >]/.test(secondHtml),
    secondHtml.slice(0, 200),
  );
  check(
    "the retry typesets the display math",
    /class="katex/.test(secondHtml),
    secondHtml.slice(0, 200),
  );
  check(
    "the retry is not the raw-source subset",
    !secondHtml.includes("$$") && !secondHtml.includes("###"),
    secondHtml.slice(0, 200),
  );

  // --- 3. Authored table CSS cannot cover the page or load a URL. The
  // sanitizer allows `style` on th/td, so declaration values are judged:
  // position/inset/z-index/url() are scrubbed, safe cell styling survives.
  // (Moved from the worker suite, whose job never installs the root
  // markdown dependencies this pipeline imports.)
  const tableHtml = await renderFullMarkdown(
    '<table><tr><td style="position:fixed;inset:0;z-index:9999;background:url(https://evil.example/pixel);background-color:#fee;text-align:center">cell</td></tr></table>',
    "qbank",
    "pack/",
  );
  check("table cell text survives", tableHtml.includes("cell"), tableHtml);
  check("table CSS position is scrubbed", !tableHtml.includes("position"), tableHtml);
  check("table CSS inset is scrubbed", !tableHtml.includes("inset"), tableHtml);
  check("table CSS z-index is scrubbed", !tableHtml.includes("z-index"), tableHtml);
  check("table CSS url() is scrubbed", !tableHtml.includes("evil.example"), tableHtml);
  check("safe table background-color survives", tableHtml.includes("background-color"), tableHtml);
  check("safe table text-align survives", tableHtml.includes("text-align"), tableHtml);

  // --- 4. The synchronous subset, as the plain-text fallback.
  const plain = renderRichText(MARKDOWN, "ebm", "packs/revision-methods", {
    plainFallback: true,
  });
  check("the plain fallback drops the math delimiters", !plain.includes("$$"), plain);
  check("the plain fallback drops the heading hashes", !plain.includes("###"), plain);
  check("the plain fallback keeps the heading text", plain.includes("Dose-response"), plain);
  check("the plain fallback keeps the formula text", plain.includes("\\frac{a}{a+c}"), plain);
  const authored = renderRichText(MARKDOWN, "ebm", "packs/revision-methods");
  check(
    "without the opt-in the subset still shows the authored source",
    authored.includes("$$") && authored.includes("###"),
    authored,
  );
} finally {
  rmSync(dir, { recursive: true, force: true });
}

for (const { name, ok } of checks) {
  console.log(`${ok ? "ok" : "FAIL"}  ${name}`);
}
if (failures.length) {
  for (const { name, detail } of failures) {
    console.log(`\n--- ${name}\n${detail}\n`);
  }
  console.log(`\n${failures.length} of ${checks.length} checks failed`);
  process.exit(1);
}
console.log(`\nall ${checks.length} checks passed`);
