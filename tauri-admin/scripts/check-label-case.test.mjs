// Run with: node --test tauri-admin/scripts/check-label-case.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { checkLabelCase } from "./check-label-case.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const read = (p) => readFileSync(join(here, "..", p), "utf8");
const views = {
  "frontend/views/config.js": read("frontend/views/config.js"),
  "frontend/views/git.js": read("frontend/views/git.js"),
  "frontend/views/cloud-services.js": read("frontend/views/cloud-services.js"),
  "frontend/views/settings.js": read("frontend/views/settings.js"),
  "frontend/views/instances.js": read("frontend/views/instances.js"),
};
const files = { styles: read("frontend/styles.css"), views };

test("field labels are sentence case everywhere", () => {
  assert.deepEqual(checkLabelCase(files), []);
});

test("uppercase creeping back into the style is caught", () => {
  const broken = { ...files, styles: files.styles.replace(/\.label \{[^}]*\}/, ".label {\n  display: block;\n  text-transform: uppercase;\n}") };
  assert.match(checkLabelCase(broken).join("; "), /uppercases again/);
});

test("letter-spacing creeping back is caught", () => {
  const broken = { ...files, styles: files.styles.replace(/\.label \{[^}]*\}/, ".label {\n  display: block;\n  letter-spacing: 0.04em;\n}") };
  assert.match(checkLabelCase(broken).join("; "), /letter-spaces again/);
});

test("a view putting uppercase back inline is caught", () => {
  const broken = {
    ...files,
    views: { ...views, "frontend/views/git.js": views["frontend/views/git.js"].replace('class: "label", style: { marginTop: "0.5rem" }', 'class: "label", style: { marginTop: "0.5rem", textTransform: "uppercase" }') },
  };
  assert.match(checkLabelCase(broken).join("; "), /puts uppercase back on a label/);
});
