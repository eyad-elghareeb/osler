#!/usr/bin/env node
/**
 * Article figures must survive Crepe: `npm run test:image-block-schema`.
 *
 * Crepe's image-block schema declares `caption: { validate: "string" }`
 * but its parseMarkdown runner passes mdast's `node.title` straight
 * through, and mdast sets `title: null` for the ordinary
 * `![](images/fig.jpg)` every imported article uses (an explicit `""`
 * title parses to null too). ProseMirror attr validation threw and the
 * node was dropped, so on the trial instance every article figure
 * vanished — no `<img>`, no network request, no error in the UI — while
 * the image files themselves served fine.
 *
 * `src/components/osler/milkdown-image-block.ts` registers a corrected
 * spec under the same node id (Milkdown upserts by id). These assertions
 * pin the runner contract: an untitled image gets an empty-string
 * caption, a titled one keeps its caption, and serialisation round-trips
 * the Crepe shape (alt carries the ratio, title carries the caption).
 */
import { createRequire } from "node:module";

const CLAIM = "runs: the image-block parseMarkdown and toMarkdown runners from milkdown-image-block.ts against untitled and titled figure nodes";
import { runNpx } from "./lib/npx.mjs";

runNpx(
  ["esbuild", "src/components/osler/milkdown-image-block.ts", "--bundle", "--platform=node", "--format=cjs", "--alias:@=./src", "--outfile=out/.image-block-schema.cjs", "--log-level=error"],
);

const requireBundle = createRequire(import.meta.url);
const { imageBlockSchemaSpec } = requireBundle("../out/.image-block-schema.cjs");

const failures = [];
const eq = (actual, expected, label) => {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) failures.push(`${label}: expected ${b}, got ${a}`);
};

/** Run parseMarkdown the way Milkdown's transformer does, capturing attrs. */
function parse(node) {
  let captured = null;
  const state = { addNode: (_type, attrs) => { captured = attrs; } };
  imageBlockSchemaSpec.parseMarkdown.runner(state, node, { name: "image-block" });
  return captured;
}

eq(imageBlockSchemaSpec.parseMarkdown.match({ type: "image-block" }), true, "matches the remark image-block node");
eq(imageBlockSchemaSpec.attrs.caption.validate, "string", "caption still validates as string");

// The trial-instance shape: no alt, no title.
eq(
  parse({ type: "image-block", url: "images/cholesteatoma-2.jpg", alt: "", title: null }),
  { src: "images/cholesteatoma-2.jpg", caption: "", ratio: 1 },
  "untitled figure gets an empty-string caption, not null",
);
// A real caption survives.
eq(
  parse({ type: "image-block", url: "images/a.jpg", alt: "1.50", title: "Figure 1" }),
  { src: "images/a.jpg", caption: "Figure 1", ratio: 1.5 },
  "titled figure keeps caption and ratio",
);
// Descriptive alt is not a ratio; it falls back to 1 rather than NaN.
eq(
  parse({ type: "image-block", url: "images/a.jpg", alt: "ECG tracing", title: null }).ratio,
  1,
  "non-numeric alt falls back to ratio 1",
);

// Serialisation keeps Crepe's shape so an edit-save round-trips.
const written = [];
const state = {
  openNode: (type) => written.push(["open", type]),
  closeNode: () => written.push(["close"]),
  addNode: (type, _a, _b, attrs) => written.push([type, attrs]),
};
imageBlockSchemaSpec.toMarkdown.runner(
  state,
  { type: { name: "image-block" }, attrs: { src: "images/a.jpg", caption: "", ratio: 1 } },
);
eq(
  written,
  [["open", "paragraph"], ["image", { title: "", url: "images/a.jpg", alt: "1.00" }], ["close"]],
  "serialises back to a paragraph image with ratio alt",
);

if (failures.length) {
  console.error(`test:image-block-schema - ${failures.length} failure(s)`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log("test:image-block-schema - ok");
console.log(`  ${CLAIM}`);
