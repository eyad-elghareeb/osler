#!/usr/bin/env node
/** UX/QC round 115 regressions, from a real-browser review at 390/1280,
 * English and Arabic: the notes editor header sat under the floating
 * phone chrome, Crepe's top-bar buttons had no accessible names, the
 * study plan's primary fill sat on a disabled button, tracker subject
 * chips and video pills were packed under their own touch halos, and a
 * leaf video folder promised "Play" for a click that only opens it.
 * CLAIM: source: the component and stylesheet text named below, read
 * from the working tree; the browser measurements are in the PR. */
const CLAIM = "source: the component and stylesheet text named below, read from the working tree";
void CLAIM;
import { readFileSync } from "node:fs";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const failures = [];
const has = (path, needle, label) => {
  if (!read(path).includes(needle)) failures.push(`${label}: ${path} is missing ${JSON.stringify(needle)}`);
};
const lacks = (path, needle, label) => {
  if (read(path).includes(needle)) failures.push(`${label}: ${path} still contains ${JSON.stringify(needle)}`);
};

/* Notes editor: fullscreen scene hides shell chrome; icon actions named. */
has("src/components/osler/notes-studio.tsx", 'setImmersiveMode(view === "editor")', "notes editor immersive");
has("src/components/osler/notes-studio.tsx", 'aria-label={t("qbank.notes.export")}', "export named");
has("src/components/osler/notes-studio.tsx", 'aria-label={t("qbank.notes.editor.delete")}', "delete named");
has("src/components/osler/notes/shared.tsx", "min-h-9 bg-transparent", "title input height");
has("src/components/osler/notes/shared.tsx", "size-6 rounded-full", "tag remove target");

/* Milkdown top bar: every icon item labelled, in both dictionaries. */
has("src/components/osler/milkdown-editor.tsx", ".milkdown-top-bar .top-bar-item", "toolbar labelling");
has("src/components/osler/milkdown-editor.tsx", "items.length === labels.length", "toolbar count guard");
for (const dict of ["src/lib/osler/i18n/en.ts", "src/lib/osler/i18n/ar.ts"]) {
  for (const key of ["bold", "italic", "bulletList", "link", "table", "math", "quote", "divider"]) {
    has(dict, `"editor.toolbar.${key}"`, `toolbar ${key} translated`);
  }
}
has("src/app/globals.css", "width: 32px;\n  height: 32px;", "toolbar item size");

/* Milkdown's own labels (QC r7): Crepe's heading selector, slash-menu
 * groups, link placeholder and image caption shipped English inside the
 * Arabic notes editor. They are named through t() now, in both dicts. */
has("src/components/osler/milkdown-editor.tsx", "headingOptions: [", "heading selector labelled");
has("src/components/osler/milkdown-editor.tsx", 't("editor.toolbar.paragraph")', "paragraph label translated");
has("src/components/osler/milkdown-editor.tsx", "textGroup: {", "slash text group labelled");
has("src/components/osler/milkdown-editor.tsx", "advancedGroup: {", "slash advanced group labelled");
has("src/components/osler/milkdown-editor.tsx", 'inputPlaceholder: t("editor.link.placeholder")', "link placeholder translated");
has("src/components/osler/milkdown-editor.tsx", 'blockCaptionPlaceholderText: t("editor.imageCaption")', "image caption translated");
for (const dict of ["src/lib/osler/i18n/en.ts", "src/lib/osler/i18n/ar.ts"]) {
  for (const key of ["editor.toolbar.paragraph", "editor.toolbar.headingLevel", "editor.slash.text", "editor.slash.list", "editor.slash.advanced", "editor.link.placeholder", "editor.imageCaption", "editor.imagePasteLink"]) {
    has(dict, `"${key}"`, `${key} translated`);
  }
}

/* Study plan: primary fill follows the first actionable slice. */
has("src/components/osler/study-plan.tsx", 'variant={plan.due > 0 ? "default" : "outline"}', "plan due primary");
has("src/components/osler/study-plan.tsx", 'variant={plan.due === 0 && plan.weak > 0 ? "default" : "outline"}', "plan weak primary");
has("src/components/osler/study-plan.tsx", "plan.due === 0 && plan.weak === 0 && plan.fresh > 0", "plan fresh primary");

/* Tracker: chips and lane add-task clear their halos. */
has("plugins/study-tracker/src/study-tracker-page.tsx", "inline-flex min-h-8 items-center gap-1.5 rounded-full", "subject chip height");
has("plugins/study-tracker/src/kanban-view.tsx", "flex min-h-10 items-center justify-center", "add task height");

/* Videos: back link and pills are finger-sized; folders say Open. */
has("src/components/osler/videos-studio/index.tsx", "flex min-h-9 items-center gap-1.5", "videos back height");
has("src/components/osler/videos-studio/index.tsx", "min-h-8 px-3 py-1.5 rounded-full", "watch pill height");
lacks("src/components/osler/videos-studio/index.tsx", 't("videos.play")', "folder card does not promise play");

if (failures.length) {
  console.error(failures.join("\n"));
  process.exit(1);
}
console.log("ux-qc-115: ok");
