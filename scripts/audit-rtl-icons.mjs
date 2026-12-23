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
 * `continue`, `advance`). A chevron in a vertical accordion, a decorative
 * arrow, or an arrow used as a bullet is not flagged.
 *
 * The guard can be the repo's own `.rtl-flip-x` utility (which mirrors the icon
 * with `scaleX(-1)` under `html[dir="rtl"]`), a Tailwind `rtl:` variant, or an
 * explicit `rtl &&` condition in the className.
 *
 * A line that genuinely needs a physical arrow opts out with the comment
 * `rtl-icon-ok: <why>` on the same line.
 */
import { readFileSync, readdirSync } from "node:fs";
import { join, relative, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ROOTS = ["src/components/osler", "src/app"];
const ICON = /<(ArrowRight|ArrowLeft|ChevronRight|ChevronLeft|MoveRight|MoveLeft)\b/;
const NAV_KEY = /"[a-zA-Z.]*(next|prev|back|forward|continue|advance)[a-zA-Z.]*"/i;
const OPT_OUT = "rtl-icon-ok";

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
      if (!ICON.test(line) || line.includes(OPT_OUT)) return;
      const context = lines.slice(Math.max(0, i - 3), i + 4).join(" ");
      // A horizontal arrow is directional by definition, nav key or not: the
      // OSCE pack card's "open" arrow pointed right in Arabic for exactly the
      // reason this check used to require a nav key nearby. Chevrons stay
      // nav-key-gated — most of them are disclosure/expand affordances whose
      // rotation, not mirroring, carries the meaning.
      const isArrow = /^<(ArrowRight|ArrowLeft|MoveRight|MoveLeft)\b/.test(line.trim());
      if (!isArrow && !NAV_KEY.test(context)) return;
      checked++;
      if (!/(rtl-flip-x|\brtl:|rtl &&)/.test(context)) {
        failures.push(
          `${relative(ROOT, file)}:${i + 1} — directional arrow with no RTL guard: ${line.trim().slice(0, 90)}`,
        );
      }
    });
  }
}

if (failures.length) {
  console.error(`\naudit:rtl-icons — FAILED (${failures.length} of ${checked} directional arrows)\n`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`ok: ${checked} directional arrow icon(s) mirror in RTL`);
