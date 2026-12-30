#!/usr/bin/env node
/**
 * Every form control in the app has an accessible name.
 *
 * Twice tonight an unlabelled control was found by accident. The voice panel's
 * fields rendered a <label> with no htmlFor and no id on the control, so the
 * words were on screen and the name was nowhere: a screen reader announced
 * unnamed inputs, and a browser test could not find a field whose label was
 * plainly visible. The caps card had the same defect one card above it, and
 * nothing was looking, because "nothing asserts it".
 *
 * The shapes this accepts:
 *   - inside a <FormField>: the FormField carries htmlFor and the control
 *     carries the matching id (a Select puts its id on the SelectTrigger);
 *   - the control names itself with aria-label / aria-labelledby;
 *   - a native input/select/textarea wrapped in a <label> (native association).
 * A control carrying a spread cannot be read here, so it is reported, not
 * silently passed: add the name explicitly or allow it below.
 *
 * Scope grew from the admin settings surfaces to all of `src/` once the
 * count outside them was measured (198 of 415 controls unnamed on
 * 2026-12-23, against 46 of 46 named inside the old scope). Two shapes
 * count as named beyond the list above:
 *   - inside a labelling wrapper (<Field label=...>, <UrwSettingRow
 *     label=...>): the wrapper clones its label onto the control as
 *     aria-label. The wrapper list below is verified against the
 *     definitions, so a wrapper that stops cloning fails here instead of
 *     silently covering its children;
 *   - the ui/input and ui/textarea primitives themselves: they forward
 *     every prop to the element, and every call site is checked as the
 *     component control it renders.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve, dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { stripComments } from "./lib/code-text.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ROOTS = ["src", "plugins"];

// Passthrough primitives: the element inside forwards its props, and the
// name is checked where the component is used.
const PRIMITIVES = new Set(["src/components/ui/input.tsx", "src/components/ui/textarea.tsx"]);

// Wrappers that clone their `label` prop onto the control as aria-label.
// Each definition is checked below for the clone, so this list cannot go
// stale in the silent direction.
const LABELLING_WRAPPERS = [
  { name: "Field", definedIn: "src/components/osler/admin/editors/structured/shared.tsx", clone: '"aria-label": label' },
  { name: "UrwSettingRow", definedIn: "src/components/osler/qbank/urworld/urworld-view.tsx", clone: '"aria-label": label' },
  { name: "SettingsField", definedIn: "src/components/osler/settings-controls.tsx", clone: '"aria-labelledby": labelId' },
];

// Component controls that render a real field, and the raw elements.
const COMPONENT_CONTROLS = new Set(["Input", "Select", "Textarea", "Switch", "Checkbox", "Combobox"]);
const RAW_CONTROLS = new Set(["input", "select", "textarea"]);
const NAMED = /aria-label=|aria-labelledby=/;

/** Index just past the '>' that closes the tag starting at `start`. */
function tagEnd(src, start) {
  let depth = 0;
  let quote = null;
  for (let i = start + 1; i < src.length; i += 1) {
    const ch = src[i];
    if (quote) {
      if (ch === "\\") i += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") quote = ch;
    else if (ch === "{") depth += 1;
    else if (ch === "}") depth -= 1;
    else if (ch === ">" && depth === 0) return i + 1;
  }
  return src.length;
}

/** Index just past the closing tag that matches the open tag at `start`. */
function blockEnd(src, start, name) {
  const re = new RegExp(`<(/?)${name}\\b`, "g");
  re.lastIndex = start;
  let depth = 0;
  let m;
  while ((m = re.exec(src))) {
    const end = tagEnd(src, m.index);
    if (m[1] === "/") {
      depth -= 1;
      if (depth === 0) return end;
    } else if (src[end - 2] !== "/") {
      depth += 1;
    }
  }
  return src.length;
}

/** Every opening tag of `names`, as {name, tagStart, tagEnd, blockEnd}. */
function findBlocks(src, names) {
  const out = [];
  const re = new RegExp(`<(${[...names].join("|")})\\b`, "g");
  let m;
  while ((m = re.exec(src))) {
    const start = m.index;
    const end = tagEnd(src, start);
    const selfClosing = src[end - 2] === "/";
    out.push({
      name: m[1],
      start,
      end,
      close: selfClosing ? end : blockEnd(src, start, m[1]),
    });
  }
  return out;
}

/** The value of an attribute, as written: "x", {`x`} or {expr}. */
function attrValue(tag, attr) {
  const at = tag.search(new RegExp(`\\b${attr}=`));
  if (at === -1) return null;
  const rest = tag.slice(at + attr.length + 1);
  if (rest[0] === '"' || rest[0] === "'") {
    const q = rest[0];
    const close = rest.indexOf(q, 1);
    return { raw: rest.slice(1, close), literal: true };
  }
  if (rest[0] === "{") {
    let depth = 0;
    for (let i = 0; i < rest.length; i += 1) {
      if (rest[i] === "{") depth += 1;
      else if (rest[i] === "}") {
        depth -= 1;
        if (depth === 0) return { raw: rest.slice(1, i), literal: false };
      }
    }
  }
  return null;
}

const normalise = (value) => value.replace(/[`"']/g, "").replace(/\s+/g, "").trim();

function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walk(path, out);
    else if (entry.name.endsWith(".tsx")) out.push(path);
  }
  return out;
}

const failures = [];
let checked = 0;

for (const wrapper of LABELLING_WRAPPERS) {
  const def = readFileSync(join(ROOT, wrapper.definedIn), "utf8");
  if (!def.includes(wrapper.clone)) {
    failures.push(
      `${wrapper.definedIn}: <${wrapper.name}> is listed as a labelling wrapper but no longer clones ${wrapper.clone} onto its control`,
    );
  }
}

for (const root of ROOTS) {
  const abs = join(ROOT, root);
  let files = [];
  try {
    files = statSync(abs).isDirectory() ? walk(abs) : [abs];
  } catch {
    continue;
  }

  for (const file of files) {
    const rel = relative(ROOT, file);
    if (PRIMITIVES.has(rel)) continue;
    const src = stripComments(readFileSync(file, "utf8"));
    const lineOf = (index) => src.slice(0, index).split("\n").length;
    const fields = findBlocks(src, ["FormField"]);
    const wrappers = findBlocks(src, LABELLING_WRAPPERS.map((w) => w.name)).filter((w) =>
      /\blabel=/.test(src.slice(w.start, w.end)),
    );
    const labels = findBlocks(src, ["label", "Label"]);
    // <Label htmlFor="x"> names whatever carries id="x" in this file, the way
    // the DOM associates them.
    const labelled = new Set();
    for (const l of labels) {
      const htmlFor = attrValue(src.slice(l.start, l.end), "htmlFor");
      if (htmlFor) labelled.add(normalise(htmlFor.raw));
    }

    for (const block of findBlocks(src, new Set([...COMPONENT_CONTROLS, ...RAW_CONTROLS]))) {
      const isComponent = COMPONENT_CONTROLS.has(block.name);
      const tag = src.slice(block.start, block.end);
      const inner = src.slice(block.start, block.close);
      // A component Select keeps its id on the trigger; a raw element on itself.
      const named = NAMED.test(tag) || NAMED.test(inner);
      if (named) { checked += 1; continue; }

      const inWrapper = wrappers.some((w) => w.start < block.start && block.start < w.close);
      if (inWrapper) { checked += 1; continue; }
      const inLabel = labels.some((l) => l.start < block.start && block.start < l.close);
      if (inLabel && (!isComponent || block.name === "Input" || block.name === "Textarea")) { checked += 1; continue; }
      const id = attrValue(inner, "id");
      if (id && labelled.has(normalise(id.raw))) { checked += 1; continue; }

      const field = fields.find((f) => f.start < block.start && block.start < f.close);
      if (field) {
        const attrs = src.slice(field.start, field.end);
        const htmlFor = attrValue(attrs, "htmlFor");
        if (htmlFor && id && normalise(htmlFor.raw) === normalise(id.raw)) { checked += 1; continue; }
        const label = (attrs.match(/label=\{[^}]*\}|label="[^"]*"/) || ["(no label)"])[0];
        const why = !htmlFor
          ? "the FormField has no htmlFor, so its label is text and not a name"
          : !id
            ? `the FormField says htmlFor=${htmlFor.raw} and no control carries an id`
            : `the FormField says htmlFor=${htmlFor.raw} and the control says id=${id.raw}`;
        failures.push(`${rel}:${lineOf(block.start)}: <${block.name}> in a FormField (${label}) - ${why}`);
        continue;
      }

      if (/\{\.\.\./.test(tag)) {
        failures.push(`${rel}:${lineOf(block.start)}: <${block.name}> takes a spread, so its name cannot be checked here - name it explicitly`);
        continue;
      }
      failures.push(`${rel}:${lineOf(block.start)}: <${block.name}> has no accessible name (no FormField htmlFor+id, no aria-label, not inside a <label>)`);
    }
  }
}

if (failures.length) {
  console.error(`audit:form-labels - FAILED (${failures.length} of ${checked + failures.length} controls)`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log(`audit:form-labels - ok (${checked} controls, every one has an accessible name)`);
