/**
 * The status-bar top inset has exactly one owner per surface.
 *
 * The app-shell header (md+) and main's phone pad already absorb
 * `--osler-top-inset`. A bar that sits BELOW them folding the inset in
 * again leaves a dead notch-sized strip above its content on inset
 * tablets (iPad PWA) — Eyad's article-header screenshot: breadcrumb row
 * floating ~47px below the shell header, tools pushed in from the edge
 * by the WCO caption reservation the shell header already made.
 *
 * Full-screen surfaces that own the viewport top (quiz, flashcard study,
 * video player, OSCE conversation, sheets, phone overlays) must keep
 * folding it; centred dialogs, popovers and in-flow bars must not.
 *
 * Run: npm run test:top-inset
 *
 * CLAIM: source: the named component files contain no second top-inset
 * fold below the shell, and the full-screen owners keep theirs.
 */
const CLAIM = "source: top-inset folds in the named component files";
void CLAIM;
import fs from "node:fs";
import { stripComments } from "./lib/code-text.mjs";

let failures = 0;
const check = (name, condition, detail) => {
  if (condition) {
    console.log(`  ok   ${name}`);
    return;
  }
  failures++;
  console.log(`  FAIL ${name}${detail ? " :: " + detail : ""}`);
};
const read = (p) => stripComments(fs.readFileSync(p, "utf8"));

// In-flow / centred / popover surfaces: no inset fold at all.
for (const [file, label] of [
  ["src/components/osler/qbank/article-picker.tsx", "article picker dialog"],
  ["src/components/osler/content-change-dialog.tsx", "content change dialog"],
]) {
  const src = read(file);
  const folds = src.match(/osler-top-inset/g) ?? [];
  check(`${label}: does not re-fold the top inset`, folds.length === 0, `${folds.length} fold(s) left`);
}

// Conditional owners: inset only where the surface owns the viewport top.
const lab = read("src/components/osler/lab-values.tsx");
check(
  "lab values: inset only on the phone full-screen overlay",
  lab.includes("isOverlay && isPhone") && lab.includes('"h-12"'),
);
const epub = read("src/components/osler/epub-chapters.tsx");
check(
  "epub chapters: inset only in the full-height sheet",
  epub.includes("topInset") && epub.includes("reserveClose topInset"),
);

// Conditional owners: PDF article (immersive, shell hidden) and notes
// editors (md+ immersive; below md main pads the inset) fold only there.
const lib = read("src/components/osler/library.tsx");
check("library: inset fold only for PDF articles", lib.includes('article.contentType === "pdf" ? "osler-wco-bar'));
const notes = read("src/components/osler/notes-studio.tsx");
check("notes: drawing/text inset gated at md (immersive)", notes.includes("md:pt-[calc(0.75rem+var(--osler-top-inset") && !notes.includes("sm:pt-[calc"));
const urw = read("plugins/urworld/src/urworld.css");
check("urworld: root does not pad inset (bar folds it)", !/\.urworld-experience \{[^}]*padding-top: var\(--osler-top-inset/.test(urw) && urw.includes(".rt-list {\n  padding-top: var(--osler-top-inset"));

// Full-screen owners keep folding it (the fix must not strip these).
for (const [file, label] of [
  ["src/components/osler/app-shell.tsx", "app shell header"],
  ["src/components/osler/qbank/quiz-view.tsx", "quiz session header"],
  ["src/components/osler/flashcard-studio/index.tsx", "flashcard study header"],
  ["src/components/osler/videos-studio/player-view.tsx", "video player header"],
]) {
  check(`${label}: still owns the top inset`, read(file).includes("var(--osler-top-inset"));
}

// QBank's title already reserves the floating phone header and its tab
// strip sits below it, so NO tab scroller may reserve it again. The opt-out
// is owned by the hub content zone as a whole (every tab, NavigationStack
// layer, skeleton and empty state inside it), never per-tab: the per-tab
// version fixed Custom/Tracker and left Content/Exams with the blank band.
const qbankHome = read("src/components/osler/qbank/home-view.tsx");
const globals = read("src/app/globals.css");
check(
  "qbank: hub content zone owns the no-second-reserve rule",
  (qbankHome.match(/osler-below-hub-chrome/g) ?? []).length === 1 &&
    !qbankHome.includes("osler-page--below-hub-chrome") &&
    globals.includes(".osler-below-hub-chrome .osler-page"),
);

console.log(failures ? `\n${failures} failed` : "\nall passed");
process.exit(failures ? 1 : 0);
