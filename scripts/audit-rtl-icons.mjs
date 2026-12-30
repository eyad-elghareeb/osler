#!/usr/bin/env node
/**
 * RTL directional-icon audit — `npm run audit:rtl-icons`.
 *
 * An arrow that means "next", "previous" or "back" points along the reading
 * direction. The Arabic UI mirrors the layout, so the icon has to mirror too:
 * a back button that still points left reads as "forward" in Arabic. Tailwind's
 * `rtl:rotate-180` does it in one class, which is why the app uses it in 34
 * places already.
 *
 * The check is deliberately narrow so it does not cry wolf: it only looks at
 * horizontal arrow icons (`ArrowLeft`, `ArrowRight`, `ChevronLeft`,
 * `ChevronRight`, `MoveLeft`, `MoveRight`) whose own tag or the three lines
 * around it mention a navigation key (`next`, `prev`, `back`, `forward`,
 * `continue`, `advance`). A decorative arrow or an arrow used as a bullet is
 * not flagged.
 *
 * Rotating disclosure chevrons are the second population. Closed, one points
 * along the reading direction; open, it points down in both languages. That
 * takes two mirrored halves: the icon flips (`rtl-flip-x`) AND a wrapper
 * rotation reverses sign (`rtl ? -90 : 90`). Either half alone is wrong in
 * Arabic — no flip leaves the closed chevron pointing right, and a flipped
 * icon under an unreversed +90 wrapper points up when open. So a chevron
 * rotating ±90 needs an RTL guard nearby, and a Motion `animate` rotate to
 * ±90 needs the `rtl ? -90` reversal on the same line. A `ChevronDown`
 * rotating 180 (down ↔ up) is direction-agnostic and stays unflagged.
 *
 * The guard can be the repo's own `.rtl-flip-x` utility (which mirrors the icon
 * with `scaleX(-1)` under `html[dir="rtl"]`), a Tailwind `rtl:` variant, or an
 * explicit `rtl &&` condition in the className.
 *
 * Hover nudges are the third population: `group-hover:translate-x-0.5` moves
 * an "open" affordance toward the reading direction's end, which is left in
 * Arabic, so it needs the mirrored `rtl:group-hover:-translate-x-0.5` (same
 * magnitude, opposite sign) on the same element. The icon flipping alone
 * (rtl-flip-x) does not move it the right way — the wrapper still slides
 * right, against the arrow it carries.
 *
 * A line that genuinely needs a physical arrow opts out with the comment
 * `rtl-icon-ok: <why>` on the same line.
 */
import { readFileSync, readdirSync } from "node:fs";
import { join, relative, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ROOTS = ["src/components/osler", "src/app", "plugins"];
const ICON = /<(ArrowRight|ArrowLeft|ChevronRight|ChevronLeft|MoveRight|MoveLeft)\b/;
const CHEVRON = /<(ChevronRight|ChevronLeft|ChevronDown|ChevronUp)\b/;
const ROTATE_90 = /-?rotate-90\b/;
const MOTION_ROTATE = /animate=\{\{\s*rotate:/;
const NAV_KEY = /"[a-zA-Z.]*(next|prev|back|forward|continue|advance)[a-zA-Z.]*"/i;
const RTL_GUARD = /(rtl-flip-x|\brtl:|rtl &&)/;
const OPT_OUT = "rtl-icon-ok";
const HOVER_NUDGE = /(?<!rtl:)group-hover:(-?)translate-x-([0-9.]+)/g;

function files(dir, acc = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files(full, acc);
    else if (entry.name.endsWith(".tsx")) acc.push(full);
  }
  return acc;
}

const failures = [];
let checked = 0;

for (const root of ROOTS) {
  for (const file of files(join(ROOT, root))) {
    const lines = readFileSync(file, "utf8").split("\n");
    lines.forEach((line, i) => {
      if (line.includes(OPT_OUT)) return;
      // A hover nudge along +x slides against the reading direction in RTL;
      // it needs the mirrored rtl: variant with the opposite sign nearby
      // (same class string, or the next cn() argument).
      for (const m of line.matchAll(HOVER_NUDGE)) {
        checked++;
        const want = `rtl:group-hover:${m[1] ? "" : "-"}translate-x-${m[2]}`;
        const around = lines.slice(i, i + 3).join(" ");
        if (!around.includes(want)) {
          failures.push(
            `${relative(ROOT, file)}:${i + 1} — hover nudge group-hover:${m[1]}translate-x-${m[2]} with no RTL mirror (want ${want}): ${line.trim().slice(0, 90)}`,
          );
        }
      }
      // A Motion wrapper rotating a disclosure chevron: the rotation sign
      // has to reverse in RTL, or the mirrored icon ends up pointing up.
      if (MOTION_ROTATE.test(line) && /\b90\b/.test(line)) {
        checked++;
        if (!/rtl \? -90/.test(line)) {
          failures.push(
            `${relative(ROOT, file)}:${i + 1} — disclosure rotation with no RTL sign reversal (want rtl ? -90 : 90): ${line.trim().slice(0, 90)}`,
          );
        }
        return;
      }
      if (!ICON.test(line) && !CHEVRON.test(line)) return;
      const context = lines.slice(Math.max(0, i - 3), i + 4).join(" ");
      // A horizontal arrow is directional by definition, nav key or not: the
      // OSCE pack card's "open" arrow pointed right in Arabic for exactly the
      // reason this check used to require a nav key nearby. A chevron that
      // rotates ±90 is a disclosure affordance whose closed direction
      // mirrors, so it is checked too; other chevrons stay nav-key-gated.
      const isArrow = /^<(ArrowRight|ArrowLeft|MoveRight|MoveLeft)\b/.test(line.trim());
      const isDisclosure = CHEVRON.test(line) && ROTATE_90.test(context);
      if (!isArrow && !isDisclosure && !(ICON.test(line) && NAV_KEY.test(context))) return;
      checked++;
      if (!RTL_GUARD.test(context)) {
        failures.push(
          `${relative(ROOT, file)}:${i + 1} — ${isDisclosure ? "rotating disclosure chevron" : "directional arrow"} with no RTL guard: ${line.trim().slice(0, 90)}`,
        );
      }
    });
  }
}

if (failures.length) {
  console.error(`\naudit:rtl-icons — FAILED (${failures.length} of ${checked} directional/disclosure icons)\n`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`ok: ${checked} directional/disclosure icon(s) mirror in RTL`);
