#!/usr/bin/env node
/**
 * A docked panel must close on Escape — `npm run test:docked-panel-escape`.
 *
 * The quiz settings panel and the flashcard settings panel are `role="dialog"`
 * elements that are NOT Radix dialogs: they are docked sheets that share the
 * screen with the surface behind them, which is why they opt out of the modal
 * audit. Opting out of modality is not opting out of the keyboard: a dialog
 * with a close button, a swipe and a header trigger, and no Escape, leaves a
 * keyboard user with no way to dismiss it at all. That was the state of both
 * panels, and it is what this checks.
 *
 * What this can see is the handler's SHAPE, not that a key press closes the
 * panel — this repo has no DOM harness, so a behavioural check is not
 * available here. The shape is still worth pinning: the failure it catches is
 * someone removing or moving the handler, and the message says where it went.
 */
import { readFileSync } from "node:fs";
import { stripComments } from "./lib/code-text.mjs";
import { resolve, dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PANELS = [
  "src/components/osler/quiz-settings-panel.tsx",
  "src/components/osler/flashcard-settings-panel.tsx",
];

const failures = [];

for (const rel of PANELS) {
  const file = resolve(ROOT, rel);
  let src;
  try {
    // Comments blanked: a handler commented out during a refactor must not
    // keep satisfying this guard. See scripts/lib/code-text.mjs.
    src = stripComments(readFileSync(file, "utf8"));
  } catch {
    failures.push(`${rel}: missing, so the panel that must close on Escape cannot be checked`);
    continue;
  }
  // The effect that registers the listener, from its opening to its dep list.
  // Two accepted shapes. `[open, onClose]` re-subscribes on every render the
  // parent re-renders, which is a listener that detaches and re-attaches while
  // a key can be in flight; `[open]` with the callback behind a ref subscribes
  // once. Both close the panel, so the guard takes either - but `[open]` alone
  // is only correct if something keeps the ref current, and that is checked
  // below rather than assumed.
  const match = src.match(/React\.useEffect\(\(\) => \{[\s\S]{0,1600}?\}, \[open(?:, onClose)?\]\);/);
  if (!match) {
    failures.push(`${rel}: no keydown effect closed by }, [open]); or }, [open, onClose]); - the panel does not close on Escape, so a keyboard user has no way out`);
    continue;
  }
  const block = match[0];
  if (!/addEventListener\("keydown"/.test(block)) failures.push(`${rel}: the Escape effect registers no keydown listener`);
  if (!/"Escape"/.test(block)) failures.push(`${rel}: the keydown listener never compares the key to "Escape"`);
  if (!/onClose\(\)|onCloseRef\.current\(\)/.test(block)) failures.push(`${rel}: the Escape branch does not call onClose()`);
  if (!/\[open, onClose\]/.test(block) && !/onCloseRef\.current = onClose/.test(src)) {
    failures.push(`${rel}: the effect depends on [open] alone and nothing assigns onCloseRef.current = onClose, so the handler would close over a stale callback`);
  }
  if (!/if \(!open/.test(block)) failures.push(`${rel}: the listener is registered regardless of whether the panel is open - it would close a panel that is already shut`);
  if (!/removeEventListener\("keydown"/.test(block)) failures.push(`${rel}: the listener is never removed, so it leaks one per open`);
}

if (failures.length) {
  console.error("test:docked-panel-escape - FAILED\n");
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`test:docked-panel-escape - ${PANELS.length} docked panels close on Escape, gated on open and cleaned up`);
