#!/usr/bin/env node
/**
 * Focus-trap arithmetic test — `npm run test:modal-focus`.
 *
 * The DOM half of the trap (`useModalFocus`) needs a browser, which this repo
 * has no harness for. The half that can be wrong in a way nobody notices is the
 * index arithmetic: a trap that stops one element short, or that sends Shift+Tab
 * from the first control to nowhere, leaves the keyboard user stuck. That part
 * is pure and is tested here against the real module the hook imports.
 */
import { build } from "esbuild";
import { join, resolve, dirname, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { writeFileSync, mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outfile = join(mkdtempSync(join(tmpdir(), "focus-trap-")), "focus-trap.mjs");

await build({
  entryPoints: [join(ROOT, "src/lib/osler/focus-trap.ts")],
  bundle: true,
  format: "esm",
  outfile,
  logLevel: "silent",
});

const { nextTrapIndex, FOCUSABLE_SELECTOR } = await import(pathToFileURL(outfile).href);

const cases = [
  // [label, activeIndex, count, shift, expected]
  ["Tab from the first of three moves on", 0, 3, false, 1],
  ["Tab from the last wraps to the first", 2, 3, false, 0],
  ["Shift+Tab from the first wraps to the last", 0, 3, true, 2],
  ["Shift+Tab from the middle steps back", 1, 3, true, 0],
  ["focus outside the list enters at the first", -1, 3, false, 0],
  ["focus outside the list with Shift enters at the last", -1, 3, true, 2],
  ["an empty trap reports no target", 0, 0, false, -1],
  ["a single control traps itself going forward", 0, 1, false, 0],
  ["a single control traps itself going back", 0, 1, true, 0],
];

const failures = [];
for (const [label, activeIndex, count, shift, expected] of cases) {
  const actual = nextTrapIndex(activeIndex, count, shift);
  if (actual !== expected) failures.push(`${label}: expected ${expected}, got ${actual}`);
}

// The selector has to keep matching the controls the dialogs actually use; a
// typo here silently produces an empty list, which reads as "no focusables".
for (const needle of ["button:not([disabled])", "a[href]", "[tabindex]:not([tabindex='-1'])"]) {
  if (!FOCUSABLE_SELECTOR.includes(needle)) failures.push(`selector lost \`${needle}\``);
}

// The trap is only useful where it is actually wired up. Every hand-rolled
// modal in the app has to show one of the mechanisms: the shared hook, its own
// focus move, or a documented reason it does not trap.
const MECHANISMS = ["useModalFocus", ".focus(", "modal-a11y-ok", "DialogPrimitive", "SheetPrimitive"];
const modalFiles = [];
for (const root of ["src/components/osler", "src/app"]) {
  const stack = [join(ROOT, root)];
  while (stack.length) {
    const dir = stack.pop();
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.name.endsWith(".tsx")) {
        const text = readFileSync(full, "utf8");
        if (!/aria-modal="true"|aria-modal=\{[^}]*\btrue\b/.test(text)) continue;
        modalFiles.push(relative(ROOT, full));
        if (!MECHANISMS.some((needle) => text.includes(needle))) {
          failures.push(`${relative(ROOT, full)} declares a modal dialog but never moves focus or traps it`);
        }
      }
    }
  }
}
if (modalFiles.length < 5) failures.push(`only ${modalFiles.length} modal dialogs found; the sweep is not seeing the app`);

// The photo viewer in the written-answer engine: a full-screen overlay that
// used to close only on click.
const viewer = readFileSync(join(ROOT, "src/components/osler/qbank/written-engine.tsx"), "utf8");
for (const needle of ["useModalFocus<HTMLDivElement>(!!viewer)", 'if (e.key !== "Escape") return;', "ref={viewerRef}"]) {
  if (!viewer.includes(needle)) failures.push(`the photo viewer lost \`${needle}\``);
}

// The walkthrough shares the screen with the app on purpose; it must say so.
const walkthrough = readFileSync(join(ROOT, "src/components/osler/walkthrough/spotlight-walkthrough.tsx"), "utf8");
if (!/aria-modal="false"/.test(walkthrough)) failures.push("the walkthrough must declare itself non-modal");

// The tour dim is click-through, so a first-run student can enter a timed
// OSCE room or a flashcard study session mid-tour; the guide card then sits
// over the session (and the OSCE clock runs). Entering either session must
// end an open tour, and only an open one — a deep-linked session must not
// consume the hub tour unseen.
for (const [label, file, needles] of [
  ["osce", "src/components/osler/osce-studio/index.tsx", [
    "endWalkthroughOnSessionEntry",
    'markWalkthroughCompleted("osce")',
    'if (phase === "conversation") onSessionEntry?.();',
    "if (!walkthroughOpenRef.current) return;",
  ]],
  ["flashcards", "src/components/osler/flashcard-studio/index.tsx", [
    "endWalkthroughOnSessionEntry",
    'markWalkthroughCompleted("flashcards")',
    'if (mode === "study") onSessionEntry?.();',
    "if (!walkthroughOpenRef.current) return;",
  ]],
]) {
  const src = readFileSync(join(ROOT, file), "utf8");
  for (const needle of needles) {
    if (!src.includes(needle)) failures.push(`the ${label} tour must end on session entry: lost \`${needle}\``);
  }
}

// Dialog/sheet close buttons are icon-only; at the 16px icon size they fall
// under any minimum target, and the old 24px box was still the smallest
// target in the app. The hit area is size-9 (36px, the default icon-button
// size), icon unchanged, offsets pulled in so the icon does not move.
for (const file of ["src/components/ui/dialog.tsx", "src/components/ui/sheet.tsx"]) {
  const src = readFileSync(join(ROOT, file), "utf8");
  if (!/absolute top-1\.5 end-1\.5 flex size-9 items-center justify-center/.test(src)) {
    failures.push(`${file} close button must keep a 36px hit area (size-9)`);
  }
}

if (failures.length) {
  console.error(`\ntest:modal-focus — FAILED (${failures.length})\n`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`ok: focus trap arithmetic wraps correctly (${cases.length} cases) and the selector covers buttons, links and tabindex`);
