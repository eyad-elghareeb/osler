#!/usr/bin/env node
/**
 * A single change event must be autosaved - `npm run test:editor-autosave-single-change`.
 *
 * The debounce is scheduled from the render in which the edit arrives, and the
 * callback closes over that render's `dirty`. When the edit is the FIRST one -
 * a paste, a drop, a programmatic fill - `setDirty(true)` has not applied yet,
 * so the timer fires into `if (!dirty) return;`, saves nothing and never
 * reschedules. Typing hides the bug: the second keystroke schedules a timer
 * from a render where `dirty` is already true, so autosave appears to work.
 *
 * So the flag the timer reads has to be a ref, and every write to the state has
 * to go through the one function that updates the ref too - otherwise the two
 * drift and this comes back in a form nobody notices.
 *
 * Source-level, like the rest of this repo's frontend guards: the behavioural
 * proof is the E2E flow that fills the body in one event and watches a draft
 * save arrive at the stubbed Worker.
 */
import { readFileSync } from "node:fs";

const SRC = "src/components/osler/admin/content-editor.tsx";
const src = readFileSync(SRC, "utf8");
const failures = [];
const has = (needle, label) => { if (!src.includes(needle)) failures.push(label); };

// The ref exists and mirrors the state.
has("const dirtyRef = React.useRef(dirty);", "the dirty flag must have a ref the timer can read");
has("dirtyRef.current = value;", "markDirty must update the ref");
has("setDirty(value);", "markDirty must still update the state");

// Every write goes through it: a bare setDirty would leave the ref stale.
// Exactly one call to setDirty, and it is the one inside markDirty: anywhere
// else would move the state without moving the ref.
const setDirtyCalls = src.split("setDirty(").length - 1;
const insideMarkDirty = /const markDirty = \(value: boolean\) => \{[\s\S]{0,200}?setDirty\(value\);/.test(src);
if (setDirtyCalls !== 1 || !insideMarkDirty) {
  failures.push(`setDirty must be called only from markDirty (found ${setDirtyCalls} call(s), inside markDirty: ${insideMarkDirty})`);
}

// The autosave paths read the ref, not the render's copy.
const body = (start, end) => src.slice(src.indexOf(start), src.indexOf(end, src.indexOf(start)));
const autoSave = body("async function autoSave()", "async function autoSaveMetadata()");
if (!/if \(!dirtyRef\.current\) return;/.test(autoSave)) failures.push("autoSave must read the unsaved flag from the ref");
if (/\bif \(!dirty\) return;/.test(autoSave)) failures.push("autoSave must not read the render's `dirty`");
const autoMeta = body("async function autoSaveMetadata()", "async function saveDraft(");
if (!/if \(!dirtyRef\.current\) return;/.test(autoMeta)) failures.push("autoSaveMetadata must read the unsaved flag from the ref");

// The debounce itself is unchanged: still scheduled from the change handler.
const change = body("function handleBodyChange(value: string)", "async function autoSave()");
if (!/debounceRef\.current = setTimeout\(\(\) => autoSave\(\), 2500\);/.test(change)) failures.push("the 2.5s debounce must still be scheduled from handleBodyChange");

if (failures.length) {
  console.error("test:editor-autosave-single-change — the single-change path is not pinned:");
  for (const failure of failures) console.error(`  · ${failure}`);
  process.exit(1);
}
console.log("test:editor-autosave-single-change — the debounce reads a ref, every write keeps it in step, both autosave paths use it");
