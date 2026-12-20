#!/usr/bin/env node
/**
 * Capability gates stay in the caller - `npm run test:admin-capability-gates`.
 *
 * A privileged control has to be gated on a capability, and the gate has to be
 * in the component that knows the capabilities. When a gated control moves into
 * a child that renders on props alone, the gate can be dropped without a single
 * failing test: the child renders because it was mounted, the mount no longer
 * asks, and the only symptom is a button that should not be there. That is the
 * regression that looks like a permissions bug in production.
 *
 * The rule this enforces, in both directions:
 *   1. No component under content-editor/ reads `capabilities`. Gates are
 *      decided once, in the editor, and passed down as booleans.
 *   2. Each gated control is mounted inside an expression naming the boolean,
 *      and that boolean is computed from a named capability.
 *
 * A control that moves into a child must therefore be mounted as
 * `{canX && <Child ... />}` or take `canX` as a prop - both keep the decision
 * in the editor, where this guard can see it.
 */
import { readFileSync, readdirSync } from "node:fs";

const EDITOR = "src/components/osler/admin/content-editor.tsx";
const PARTS_DIR = "src/components/osler/admin/content-editor";
const read = (p) => readFileSync(p, "utf8");
const failures = [];

/* ── 1. Children never see capabilities ──────────────────────────────────── */
for (const file of readdirSync(PARTS_DIR).filter((f) => /\.tsx?$/.test(f))) {
  const src = read(`${PARTS_DIR}/${file}`);
  // The word may appear in a comment explaining the rule; code may not use it.
  const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  if (/\bcapabilities\b/.test(code)) {
    failures.push(`${file} reads \`capabilities\`; pass a resolved boolean from the editor instead`);
  }
}

/* ── 2. Every opener sits behind its gate ────────────────────────────────── */
// The gated thing is the control that OPENS a privileged action, not the dialog
// that renders it: the dialog mounts unconditionally and can only be reached
// through an opener. So each opener expression is checked for its flag in the
// block that renders it (a source window, which is the only tool this repo has
// on the frontend), and each flag for the capability behind it.
const editor = read(EDITOR);
const GATES = [
  { capability: "manageUsers", flag: "showDelete", openers: ["setDeleteOpen(true)"] },
  { capability: "publishDirect", flag: "showPublish", openers: ["setPublishOpen(true)"] },
  { capability: "viewStats", flag: "showQStats", openers: ["setQstatsOpen(true)"] },
  { capability: "manageContent", flag: "showPromote", openers: ["onClick={promoteToManaged}", "void promoteToManaged()"] },
];

for (const { capability, flag, openers } of GATES) {
  if (!new RegExp(`const ${flag}\\s*=[^;]*capabilities\\.${capability}`).test(editor)) {
    failures.push(`${flag} must be computed from capabilities.${capability} in the editor`);
    continue;
  }
  for (const opener of openers) {
    const occurrences = editor.split(opener).length - 1;
    if (occurrences === 0) {
      failures.push(`no ${opener} in the editor; the ${capability} control moved or was renamed - update this guard`);
      continue;
    }
    let from = 0;
    for (let i = 0; i < occurrences; i++) {
      const at = editor.indexOf(opener, from);
      from = at + opener.length;
      const window = editor.slice(Math.max(0, at - 600), at);
      if (!new RegExp(`\\b${flag}\\b`).test(window)) {
        failures.push(`${opener} at ${EDITOR}:${editor.slice(0, at).split("\n").length} is not inside ${flag}; a capability gate was lost`);
      }
    }
  }
}

// The promote control lives in the metadata dialog, so its gate travels as a
// resolved boolean rather than the capability object.
if (!/canPromote=\{!!capabilities\.manageContent\}/.test(editor)) {
  failures.push("the metadata dialog must receive canPromote={!!capabilities.manageContent}");
}

if (failures.length) {
  console.error("test:admin-capability-gates — gated controls drifted:");
  for (const failure of failures) console.error(`  · ${failure}`);
  process.exit(1);
}
console.log(`test:admin-capability-gates — ${GATES.length} gates hold, ${readdirSync(PARTS_DIR).length} parts read no capabilities`);
