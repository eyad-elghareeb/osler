#!/usr/bin/env node
/**
 * Content editor: unsaved edits must survive leaving the page - `npm run test:editor-autosave`.
 *
 * The admin editor autosaves on a 2.5s debounce and guards tab-close with
 * beforeunload. Client-side navigation fires neither: clicking a sidebar link
 * or pressing Back unmounts the editor with the debounce still waiting, so the
 * last couple of seconds of typing vanish with no prompt and no toast. The
 * flush-on-unmount below closes that window.
 *
 * Source-level, like the rest of this repo's frontend guards: there is no DOM
 * harness, and each assertion is a line a reviewer can check.
 */
import { readFileSync } from "node:fs";

const SRC = "src/components/osler/admin/content-editor.tsx";
const src = readFileSync(SRC, "utf8");
const failures = [];
const has = (needle, label) => {
  if (!src.includes(needle)) failures.push(label);
};

// The flush has to exist, run on unmount, and see fresh state.
has("const flushOnUnmountRef = React.useRef<() => void>(() => {});", "flush ref must be declared");
has("flushOnUnmountRef.current = () => {", "flush ref must be refreshed every render");
has("React.useEffect(() => () => flushOnUnmountRef.current(), []);", "unmount must run the flush");

// Flushing means cancelling the pending timer and saving once, not twice.
const flushBody = src.slice(
  src.indexOf("flushOnUnmountRef.current = () => {"),
  src.indexOf("React.useEffect(() => () => flushOnUnmountRef.current(), []);"),
);
if (!/clearTimeout\(debounceRef\.current\)/.test(flushBody)) failures.push("flush must cancel the pending debounce");
if (!/if \(dirty\) void autoSave\(\);/.test(flushBody)) failures.push("flush must save only when dirty");

// The guards that keep the flush safe.
has("if (savingRef.current) return; // a manual save is in flight", "autoSave must still bail while a manual save is in flight");
has('window.addEventListener("beforeunload", beforeUnload);', "the tab-close guard must stay");

// ── A save that failed must not be reported as one that worked ─────────────
// Adopting a raw file routes to the managed draft after pushing unsaved edits
// into it. Swallowing that save's failure navigated away with the edits gone
// and an "adopted" toast on screen; publishing mirrors the article details in
// a sidecar, and swallowing that left students on the previous details under a
// clean "Published".
const promoteBody = src.slice(src.indexOf("async function promoteToManaged()"), src.indexOf("async function submit()"));
if (!/const pushed = await adminApi\.saveDraft\(res\.id, bodyRef\.current\)/.test(promoteBody)) {
  failures.push("adopt must keep the result of pushing the unsaved edits");
}
if (/adminApi\.saveDraft\(res\.id, bodyRef\.current\)\.catch\(\(\) => \{\}\)/.test(promoteBody)) {
  failures.push("adopt must not swallow a refused draft save");
}
if (!/if \(!pushed\) \{[\s\S]{0,200}return;/.test(promoteBody)) {
  failures.push("adopt must stay on the editor when the unsaved edits could not be saved");
}
if (!promoteBody.includes("admin.toast.adoptEditsLost")) {
  failures.push("adopt must say when the unsaved edits were not saved");
}
const publishBody = src.slice(src.indexOf("let sidecarFailed = false;"), src.indexOf("void resolveLinkedReport(silent);"));
if (!publishBody) failures.push("publish must track whether the article sidecar was saved");
if (/uploadFile\(sidecarKeyForR2Key\(pubKey\)[\s\S]{0,200}\.catch\(\(\) => \{\}\)/.test(src)) {
  failures.push("publish must not swallow a refused sidecar upload");
}
if (!/variant: sidecarFailed \? "destructive" : undefined/.test(src)) {
  failures.push("publish must not report a clean success when the article details did not save");
}
if (!src.includes("admin.content.publishedSidecarFailed")) {
  failures.push("publish must say when the article details were not saved");
}
for (const dict of ["src/lib/osler/i18n/en-admin.ts", "src/lib/osler/i18n/ar-admin.ts"]) {
  for (const key of ["admin.toast.adoptEditsLost", "admin.content.publishedSidecarFailed"]) {
    if (!readFileSync(dict, "utf8").includes(`"${key}"`)) failures.push(`${dict} is missing ${key}`);
  }
}

if (failures.length) {
  console.error(`FAIL - ${failures.length} autosave problem(s):`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log("OK  - pending autosave is flushed on unmount, gated on dirty, and cannot race a manual save");
