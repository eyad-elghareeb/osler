#!/usr/bin/env node
/**
 * Hover-only action + primitive close-button audit —
 * `npm run audit:hover-reveal`.
 *
 * Two ways a control existed for a mouse and not for anyone else:
 *
 * 1. Hover-only reveal. `opacity-0 group-hover:opacity-100` on an action (or
 *    the wrapper holding it) leaves touch users with an invisible but
 *    tappable control — renaming or deleting becomes a guessing game. The
 *    breakpoint variant (`md:opacity-0 md:group-hover:opacity-100`,
 *    `max-sm:opacity-100`) is the same bug with a width check standing in
 *    for a hover check: a tablet is wide AND has no hover. The sanctioned
 *    forms are the `osler-hover-reveal` class (shown at rest under
 *    `@media (hover: none)`, see globals.css) or gating the hidden state
 *    itself on `[@media(hover:hover)]:opacity-0`. `focus-within` alone is
 *    not a fix — it helps the keyboard, not the finger — and the touch
 *    form alone is not a fix either: without a `focus-visible:` /
 *    `focus-within:` reveal the keyboard tabs onto an invisible control,
 *    so every non-decorative reveal must carry both forms. The focus form
 *    may sit in a neighbouring cn() literal (the tracker row action keeps
 *    it in the base string), so it is searched in a window around the
 *    reveal literal, the same trade the opt-out lookback makes. A decorative
 *    overlay on an always-visible control (an eye icon over a thumbnail
 *    button) is not an action and may opt out with a
 *    `hover-reveal-ok: <why>` comment on or directly above it, the same
 *    convention audit:modal-a11y uses.
 *
 * 2. Primitive close buttons. audit:icon-buttons only sees `<button>` /
 *    `<Button>`, so the Radix `*Primitive.Close` built into Dialog, Sheet,
 *    the swipeable sheets and Toast escaped it: they shipped unnamed, then
 *    named but 16–24px. Every built-in close (one with children; the
 *    self-closing pass-through wrappers are named by their callers) must
 *    carry an accessible name (`aria-label` or an `sr-only` child) and a
 *    `size-9` (36px) hit area.
 *
 * Scope limit, stated plainly: the reveal check reads one string literal at
 * a time, so splitting `opacity-0` and `group-hover:opacity-100` across two
 * cn() arguments escapes it. That is a deliberate trade — the alternative
 * is flagging every file that mentions both anywhere — and the literal is
 * where every instance of this bug has actually lived.
 */
const CLAIM = "source: class-string literals and Radix Primitive.Close elements in src and plugins tsx";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { stripComments } from "./lib/code-text.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ROOTS = ["src", "plugins"];
const OPT_OUT = "hover-reveal-ok";
/** How far above a literal its opt-out comment may sit, in characters. */
const OPT_OUT_LOOKBACK = 600;

function files(dir, acc = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files(full, acc);
    else if (/\.tsx$/.test(entry.name)) acc.push(full);
  }
  return acc;
}

const lineOf = (src, index) => src.slice(0, index).split("\n").length;

// A reveal: hidden at rest, shown by hovering an ancestor. The hidden half
// may carry a breakpoint (`md:opacity-0`) and the group may be named
// (`group-hover/branch:opacity-100`); neither changes the bug.
const HIDDEN = /(?:^|\s)(?:[a-z]+:|\[@media\(hover:hover\)\]:)?opacity-0(?:\s|$)/;
const REVEAL =
  /(?:^|\s)(?:[a-z]+:|\[@media\(hover:hover\)\]:)?group-hover(?:\/[\w-]+)?:opacity-100(?:\s|$)/;
const FOCUS_REVEAL = /focus(?:-visible|-within)?:opacity-100/;
/** How far either side of a reveal literal its focus form may sit. */
const FOCUS_WINDOW = 600;
// The hidden state itself gated on hover capability is the fixed form.
const HOVER_GATED = /\[@media\(hover:hover\)\]:opacity-0/;
// The reveal class as a whole token: `osler-hover-reveal--tap` alone only
// sizes the target (globals.css keeps it opacity-neutral so a disabled
// action can carry it and stay hidden), so a substring test would pass a
// reveal that is still invisible on touch.
const TOUCH_REVEAL = /(?:^|\s)osler-hover-reveal(?=\s|$)/;
// Likewise size-9 as the button's own token: `[&_svg]:size-9` sizes the
// icon inside a still-undersized close.
const CLOSE_SIZE = /(?:^|[\s"'])size-9(?=[\s"'])/;

const failures = [];
let reveals = 0;
let closes = 0;

for (const file of ROOTS.flatMap((root) => files(join(ROOT, root)))) {
  const raw = readFileSync(file, "utf8");
  // Comments blanked (offsets preserved) so prose about the pattern — this
  // file's own header included, in tsx form — is not mistaken for the bug.
  const src = stripComments(raw, file);
  const rel = relative(ROOT, file);

  for (const match of src.matchAll(/"([^"\n]*)"|'([^'\n]*)'|`([^`]*)`/g)) {
    const literal = match[1] ?? match[2] ?? match[3] ?? "";
    if (!HIDDEN.test(literal) || !REVEAL.test(literal)) continue;
    const before = raw.slice(Math.max(0, match.index - OPT_OUT_LOOKBACK), match.index);
    if (before.includes(OPT_OUT)) continue;
    reveals++;
    if (!TOUCH_REVEAL.test(literal) && !HOVER_GATED.test(literal)) {
      failures.push(
        `${rel}:${lineOf(src, match.index)} hover-only reveal with no touch form: ` +
          `"${literal.trim().slice(0, 90)}" — add osler-hover-reveal, gate the ` +
          `hidden state on [@media(hover:hover)], or opt out with ${OPT_OUT}: <why>`,
      );
    }
    const around = src.slice(
      Math.max(0, match.index - FOCUS_WINDOW),
      match.index + match[0].length + FOCUS_WINDOW,
    );
    if (!FOCUS_REVEAL.test(around)) {
      failures.push(
        `${rel}:${lineOf(src, match.index)} hover reveal with no keyboard form: ` +
          `"${literal.trim().slice(0, 90)}" — add focus-visible:opacity-100 ` +
          `(or focus-within: on the wrapper), or opt out with ${OPT_OUT}: <why>`,
      );
    }
  }

  for (const match of src.matchAll(/<(\w*Primitives?\.Close)\b/g)) {
    // End of the opening tag, respecting braces and quotes (cn() calls and
    // arrow props both contain `>`).
    let depth = 0;
    let quote = null;
    let tagEnd = -1;
    for (let j = match.index; j < src.length; j++) {
      const c = src[j];
      if (quote) {
        if (c === quote && src[j - 1] !== "\\") quote = null;
        continue;
      }
      if (c === '"' || c === "'" || c === "`") quote = c;
      else if (c === "{") depth++;
      else if (c === "}") depth--;
      else if (c === ">" && depth === 0) {
        tagEnd = j + 1;
        break;
      }
    }
    if (tagEnd === -1) continue;
    const openTag = src.slice(match.index, tagEnd);
    // Self-closing = pass-through wrapper; its caller supplies the name.
    if (openTag.endsWith("/>")) continue;
    closes++;
    const closeTag = `</${match[1]}>`;
    const element = src.slice(match.index, src.indexOf(closeTag, tagEnd) + closeTag.length);
    const where = `${rel}:${lineOf(src, match.index)} <${match[1]}>`;
    if (!/aria-label|sr-only/.test(element)) {
      failures.push(`${where} built-in close button has no accessible name (aria-label or sr-only child)`);
    }
    if (!CLOSE_SIZE.test(openTag)) {
      failures.push(`${where} built-in close button must keep a 36px hit area (size-9)`);
    }
  }
}

if (failures.length) {
  console.error(`audit:hover-reveal - FAILED (${failures.length})`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log(
  `audit:hover-reveal - ok (${reveals} hover reveals carry touch and keyboard forms; ${closes} built-in close buttons named at 36px)`,
);
console.log(`  ${CLAIM}`);
