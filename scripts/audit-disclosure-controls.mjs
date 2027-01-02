#!/usr/bin/env node
/**
 * A disclosure that says it is expanded must name what it expanded.
 *
 * #1195 wired the student disclosures (aria-expanded + aria-controls
 * pointing at the region, controls only while the region is in the DOM).
 * The same class survived everywhere else: admin rows, plugin menus and
 * pickers announced "expanded" with no controlled element, so a screen
 * reader user heard the state change and had no programmatic way to the
 * panel that appeared. This audit is the ratchet for the whole class.
 *
 * Every JSX element carrying aria-expanded must also carry aria-controls
 * in the same tag. Two patterns are exempt because the WAI-ARIA pattern
 * itself carries the relationship differently:
 *
 *   - role="treeitem": expansion is the tree structure; the children are
 *     the following treeitems, not a separate controlled region.
 *   - Radix triggers (Popover/DropdownMenu/Menu): the primitive injects
 *     aria-expanded and aria-controls itself, so hand-written copies are
 *     duplicates — remove them rather than adding an exemption here.
 *
 * The Milkdown collapsible headings set aria-expanded imperatively on an
 * <h2>/<h3> (not a JSX tag, so this audit cannot see it); that surface is
 * tracked in #1235 because the heading is not keyboard-operable at all.
 */
const CLAIM = "source: aria-expanded attributes in src and plugins tsx, their tags as written";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve, dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { stripComments } from "./lib/code-text.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walk(path, out);
    else if (entry.name.endsWith(".tsx")) out.push(path);
  }
  return out;
}

/** The JSX opening tag around the attribute at `index` (best effort). */
function tagAround(src, index) {
  const start = src.lastIndexOf("<", index);
  let depth = 0;
  let quote = null;
  for (let i = start + 1; i < src.length; i += 1) {
    const ch = src[i];
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") quote = ch;
    else if (ch === "{") depth += 1;
    else if (ch === "}") depth -= 1;
    else if (ch === ">" && depth === 0) return src.slice(start, i + 1);
  }
  return src.slice(start);
}

const failures = [];
let disclosures = 0;
let treeitems = 0;

for (const file of [...walk(join(ROOT, "src")), ...walk(join(ROOT, "plugins"))]) {
  const rel = relative(ROOT, file);
  const src = stripComments(readFileSync(file, "utf8"));
  const lineOf = (index) => src.slice(0, index).split("\n").length;

  for (const match of src.matchAll(/aria-expanded[=\s]/g)) {
    const tag = tagAround(src, match.index);
    // Imperative setAttribute / selector strings are not JSX tags.
    if (!/^<[A-Za-z]/.test(tag)) continue;
    if (tag.includes('role="treeitem"')) {
      treeitems += 1;
      continue;
    }
    disclosures += 1;
    if (!tag.includes("aria-controls")) {
      failures.push(
        `${rel}:${lineOf(match.index)}: aria-expanded without aria-controls ` +
          "(name the region, controls only while it is in the DOM)",
      );
    }
  }
}

if (failures.length) {
  console.error(`audit:disclosure-controls - FAILED (${failures.length})`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log(
  `audit:disclosure-controls - ok (${disclosures} disclosures name their region, ${treeitems} treeitems exempt)`,
);
console.log(`  ${CLAIM}`);
