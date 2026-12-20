#!/usr/bin/env node
/**
 * The content editor's extracted pieces stay extracted - `npm run test:content-editor-split`.
 *
 * Source-level, like the rest of this repo's frontend guards: there is no DOM
 * harness. What it can pin is the shape of the split, and the two things a
 * split quietly breaks:
 *
 *   A copy left behind. A helper re-declared in the editor still works, so
 *   nothing fails while the two copies drift apart. Each moved symbol must be
 *   defined exactly once across the set and imported by the editor.
 *
 *   A reordered type switch. FormEditorSwitch routes a body to one of seven
 *   editors by testing its arrays in a fixed order, and the order is the
 *   behaviour: a pack with questions and prompts must reach MixedEditor before
 *   the questions branch, or half of it disappears from the form. The branch
 *   sequence is asserted, not just the branches' presence.
 */
import { readFileSync } from "node:fs";

const EDITOR = "src/components/osler/admin/content-editor.tsx";
const KEYS = "src/components/osler/admin/content-editor/keys.ts";
const SWITCH = "src/components/osler/admin/content-editor/form-editor-switch.tsx";
const DIALOGS = [
  "src/components/osler/admin/content-editor/delete-dialog.tsx",
  "src/components/osler/admin/content-editor/unsaved-back-dialog.tsx",
  "src/components/osler/admin/content-editor/meta-dialog.tsx",
  "src/components/osler/admin/content-editor/duplicate-scan-dialog.tsx",
  "src/components/osler/admin/content-editor/publish-dialog.tsx",
];
const FILES = [EDITOR, KEYS, SWITCH, ...DIALOGS];

const read = (path) => readFileSync(path, "utf8");
const sources = Object.fromEntries(FILES.map((f) => [f, read(f)]));
const failures = [];

/** Every place a name is declared, across the set. */
function definitions(name) {
  const found = [];
  for (const [file, text] of Object.entries(sources)) {
    const declaration = new RegExp(`^\\s*(?:export\\s+)?(?:async\\s+)?(?:function|const|class)\\s+${name}\\b`, "gm");
    const count = (text.match(declaration) ?? []).length;
    for (let i = 0; i < count; i++) found.push(file);
  }
  return found;
}

/* ── Moved symbols are defined once, where they now live ──────────────────── */
const MOVED = {
  [KEYS]: ["isBinaryArtifactKey", "DRAFT_PREVIEW_MAX_BYTES", "ARTIFACT_REPLACE_MAX_BYTES", "STATUS_COLOR", "sidecarKeyForR2Key", "isFormSupported", "inferContentTypeFromR2Key"],
  [SWITCH]: ["FormEditorSwitch"],
  "src/components/osler/admin/content-editor/delete-dialog.tsx": ["DeleteContentDialog"],
  "src/components/osler/admin/content-editor/unsaved-back-dialog.tsx": ["UnsavedBackDialog"],
  "src/components/osler/admin/content-editor/meta-dialog.tsx": ["ContentMetaDialog"],
  "src/components/osler/admin/content-editor/duplicate-scan-dialog.tsx": ["DuplicateScanDialog"],
  "src/components/osler/admin/content-editor/publish-dialog.tsx": ["PublishDialog"],
};
for (const [home, names] of Object.entries(MOVED)) {
  for (const name of names) {
    const where = definitions(name);
    if (where.length !== 1) failures.push(`${name} must be defined exactly once across the set, found in: ${where.join(", ") || "nowhere"}`);
    else if (where[0] !== home) failures.push(`${name} belongs in ${home}, found in ${where[0]}`);
  }
}

/* ── The editor imports what it uses and keeps no local copy ──────────────── */
const editor = sources[EDITOR];
for (const [home, names] of Object.entries(MOVED)) {
  for (const name of names) {
    if (definitions(name).includes(EDITOR)) failures.push(`${EDITOR} still declares ${name}`);
    const imported = new RegExp(`\\b${name}\\b`).test(editor);
    if (!imported) failures.push(`${EDITOR} never uses ${name}; if it is gone, drop it from ${home}`);
  }
}
if (!/from "@\/components\/osler\/admin\/content-editor\/keys"/.test(editor)) failures.push(`${EDITOR} must import from content-editor/keys`);
if (!/from "@\/components\/osler\/admin\/content-editor\/form-editor-switch"/.test(editor)) failures.push(`${EDITOR} must import from content-editor/form-editor-switch`);

/* ── No re-implementation of the switch inside the editor ─────────────────── */
for (const marker of ["Array.isArray(parsed?.stations)", "Array.isArray(parsed?.videos)", "Array.isArray(parsed?.subdecks)"]) {
  if (editor.includes(marker)) failures.push(`${EDITOR} routes content types itself again (${marker}); the switch belongs in form-editor-switch.tsx`);
}
for (const [component] of [["FormEditorSwitch"], ["DeleteContentDialog"], ["UnsavedBackDialog"], ["ContentMetaDialog"], ["DuplicateScanDialog"], ["PublishDialog"]]) {
  const mounts = (editor.match(new RegExp(`<${component}\\b`, "g")) ?? []).length;
  if (mounts !== 1) failures.push(`the editor must render ${component} exactly once, found ${mounts}`);
}

/* ── The branch order is the behaviour ────────────────────────────────────── */
const switchSrc = sources[SWITCH];
const ORDER = [
  ["mixed", "hasMcq && hasWritten"],
  ["osce", "Array.isArray(parsed?.stations)"],
  ["video", "Array.isArray(parsed?.videos)"],
  ["flashcard", "Array.isArray(parsed?.cards)"],
  ["bank passages", "Array.isArray(parsed?.passages)"],
  ["written", "Array.isArray(parsed?.prompts)"],
  ["quiz questions", "Array.isArray(parsed?.questions)"],
  ["emq", "Array.isArray(parsed?.emqs)"],
];
let cursor = 0;
for (const [label, marker] of ORDER) {
  const at = switchSrc.indexOf(marker, cursor);
  if (at === -1) {
    failures.push(`the ${label} branch is missing or out of order: expected "${marker}" after the previous branch`);
    continue;
  }
  cursor = at + marker.length;
}
// The legacy fall-forward by contentType must come after every array branch,
// so a body with no collection still reaches its own editor.
const lastArray = Math.max(...ORDER.map(([, marker]) => switchSrc.indexOf(marker)));
for (const type of ["exam", "bank", "written", "mixed", "flashcard", "osce", "video"]) {
  const at = switchSrc.indexOf(`contentType === "${type}"`);
  if (at === -1) failures.push(`the fall-forward branch for ${type} is missing`);
  else if (at < lastArray) failures.push(`the fall-forward branch for ${type} comes before the array branches; a body with a collection would lose it`);
}

if (failures.length) {
  console.error("test:content-editor-split — the split drifted:");
  for (const failure of failures) console.error(`  · ${failure}`);
  process.exit(1);
}
console.log(`test:content-editor-split — ${Object.values(MOVED).flat().length} symbols in place, ${ORDER.length} branches in order, one switch mount`);
