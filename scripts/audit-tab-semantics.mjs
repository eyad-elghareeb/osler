#!/usr/bin/env node
/**
 * Hand-rolled tablists and radiogroups carry the full WAI-ARIA pattern.
 *
 * Measured 2026-12-23: of the four hand-rolled tab strips, only the qbank
 * hub had the whole pattern (roving tabindex, arrow keys, tab/panel
 * wiring). The export format tabs and the quiz mobile tabs announced
 * themselves as tabs but had no panel, no ids and no arrow-key movement,
 * and the videos watch filter wore tab semantics for what is a filter.
 * SegmentedControl's radiogroup likewise had checked radios that Tab
 * walked through one by one.
 *
 * Every element with role="tab" must carry aria-selected, an id,
 * aria-controls and a roving tabIndex; its tablist must be named and move
 * with the arrows (rovingKeyDown); the controlled panel must exist in the
 * same file. Radios in a hand-rolled radiogroup get the same treatment.
 * Radix Tabs need none of this — the primitive owns the pattern.
 */
const CLAIM = "source: role=\"tab\" and role=\"radio\" definitions in src tsx, their aria wiring and rovingKeyDown handlers as written";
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
let tabs = 0;
let radios = 0;

for (const file of [...walk(join(ROOT, "src")), ...walk(join(ROOT, "plugins"))]) {
  const rel = relative(ROOT, file);
  const src = stripComments(readFileSync(file, "utf8"));
  const lineOf = (index) => src.slice(0, index).split("\n").length;

  for (const match of src.matchAll(/role="(tab|radio)"/g)) {
    // A selector string ('[role="tab"]') is not an element.
    if (src[match.index - 1] === "[") continue;
    const tag = tagAround(src, match.index);
    if (!/^<[A-Za-z]/.test(tag)) continue;
    const at = `${rel}:${lineOf(match.index)}`;
    if (match[1] === "tab") {
      tabs += 1;
      for (const attr of ["aria-selected", "id=", "aria-controls", "tabIndex"]) {
        if (!tag.includes(attr)) failures.push(`${at}: role="tab" without ${attr}`);
      }
      const controls = tag.match(/aria-controls=(?:"([^"]+)"|\{`([^`$]+)\$\{)/);
      const panelId = controls?.[1] ?? controls?.[2];
      if (panelId && !src.includes(`id="${panelId}"`) && !src.includes(`id={\`${panelId}`)) {
        failures.push(`${at}: aria-controls="${panelId}" but no element carries that id in this file`);
      }
    } else {
      radios += 1;
      for (const attr of ["aria-checked", "tabIndex"]) {
        if (!tag.includes(attr)) failures.push(`${at}: role="radio" without ${attr}`);
      }
    }
  }

  for (const match of src.matchAll(/role="(tablist|radiogroup)"/g)) {
    const tag = tagAround(src, match.index);
    if (!/^<[A-Za-z]/.test(tag)) continue;
    const at = `${rel}:${lineOf(match.index)}`;
    if (!/aria-label=|aria-labelledby=/.test(tag)) {
      failures.push(`${at}: role="${match[1]}" without an accessible name`);
    }
    // Native <input type="radio"> groups and the quiz choices' Up/Down
    // handler own their movement without rovingKeyDown.
    const after = src.slice(match.index, match.index + 4000);
    const ownsMovement =
      tag.includes("rovingKeyDown") ||
      after.includes('type="radio"') ||
      tag.includes("ArrowDown");
    if (!ownsMovement) {
      failures.push(`${at}: role="${match[1]}" without arrow-key movement (rovingKeyDown)`);
    }
  }
}

if (failures.length) {
  console.error(`audit:tab-semantics - FAILED (${failures.length})`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log(`audit:tab-semantics - ok (${tabs} tab definitions, ${radios} radio definitions, all wired)`);
console.log(`  ${CLAIM}`);
