#!/usr/bin/env node
/**
 * Hand-rolled panels close on Escape through ONE stack —
 * `npm run test:docked-panel-escape`.
 *
 * Every panel registers a layer with useEscapeLayer while open; the
 * topmost layer alone answers Escape, peeling one surface at a time, and
 * a foreign aria-modal dialog (Radix confirm/sheet) owns the key instead.
 * A panel with its own window Escape listener breaks the peeling (co-open
 * panels all close, or none once the panel itself is aria-modal), so this
 * guard pins: registration present, no local Escape listener, and the
 * stack's own arbitration shape.
 */
import { readFileSync } from "node:fs";
import { stripComments } from "./lib/code-text.mjs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PANELS = [
  "src/components/osler/quiz-settings-panel.tsx",
  "src/components/osler/flashcard-settings-panel.tsx",
  "src/components/osler/notes-panel.tsx",
  "src/components/osler/ai-assistant.tsx",
  "src/components/osler/lab-values.tsx",
  "src/components/osler/article-modal.tsx",
  "src/components/osler/calculator.tsx",
  "src/components/osler/mermaid-modal.tsx",
  "src/components/osler/app-shell.tsx",
  "src/components/osler/qbank/urworld/urworld-window.tsx",
  "src/components/ui/image-lightbox.tsx",
  "src/components/osler/content-context-menu.tsx",
  "src/components/osler/pdf-reader/marks-panel.tsx",
];

const failures = [];

for (const rel of PANELS) {
  let src;
  try {
    src = stripComments(readFileSync(resolve(ROOT, rel), "utf8"));
  } catch {
    failures.push(`${rel}: missing, so its Escape layer cannot be checked`);
    continue;
  }
  if (!/useEscapeLayer\(/.test(src)) {
    failures.push(`${rel}: never registers useEscapeLayer - Escape cannot reach it through the stack`);
  }
  // notes-panel folder inputs cancel rename on Escape at the target -
  // that is the handler the stack deliberately lets through.
  if (rel !== "src/components/osler/notes-panel.tsx" && /key === "Escape"|key !== "Escape"/.test(src)) {
    failures.push(`${rel}: handles Escape locally instead of through useEscapeLayer - co-open panels will double-close or strand the key`);
  }
}

const stack = stripComments(readFileSync(resolve(ROOT, "src/lib/osler/escape-stack.ts"), "utf8"));
if (!/b\.layer\.priority - a\.layer\.priority \|\| b\.index - a\.index/.test(stack)) failures.push("escape-stack: dispatch is not priority-first with LIFO tiebreak (stable sort alone answers oldest-first)");
if (!/hasForeignAriaModal\(\)/.test(stack)) failures.push("escape-stack: never stands down for a foreign aria-modal dialog");
if (!/data-state/.test(stack)) failures.push("escape-stack: exiting (data-state=closed) dialogs are not excluded from foreign");
if (/stopPropagation|stopImmediatePropagation/.test(stack)) failures.push("escape-stack: stops propagation - target handlers (folder rename cancel) would never see Escape");
if (!/event\.preventDefault\(\)/.test(stack)) failures.push("escape-stack: consumed Escape is not preventDefaulted");
if (!/defaultPrevented/.test(stack) || !/isComposing/.test(stack)) failures.push("escape-stack: ignores defaultPrevented or IME composition");

if (failures.length) {
  console.error("test:docked-panel-escape - FAILED\n");
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`test:docked-panel-escape - ${PANELS.length} panels register on the shared Escape stack; arbitration shape pinned`);
