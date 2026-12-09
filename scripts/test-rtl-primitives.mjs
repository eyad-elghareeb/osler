#!/usr/bin/env node
/**
 * RTL primitive guards — `npm run test:rtl-primitives`.
 *
 * The logical-property audit (`audit:rtl-logical`) skips `src/components/ui`
 * on purpose, because those vendor files follow their own physical `side`
 * props. That exemption hides a different bug class: primitives that draw
 * progress with a hand-rolled transform or translate a knob with a physical
 * `translate-x`, both of which are correct in English and backwards in Arabic.
 * Radix's own direction handling does not reach those: it moves a component
 * from one physical side to the other, it does not flip a transform the
 * component writes itself.
 *
 * So this test pins the three things that keep the mirrored UI honest:
 *   1. the app still wraps everything in a Radix DirectionProvider;
 *   2. the progress indicator fills by width, never by translateX;
 *   3. the switch thumb's checked offset has an `rtl:` counterpart.
 *
 * A source-level test is the right shape here: there is no DOM harness in this
 * repo, and each assertion is a one-line invariant that a reviewer can check by
 * eye in the same file.
 */
import { readFileSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(join(ROOT, rel), "utf8");

const failures = [];

// 1. Radix reads direction from its own provider, not from <html dir>.
const provider = read("src/components/osler/i18n-provider.tsx");
if (!/<DirectionProvider\s+dir=\{/.test(provider)) {
  failures.push(
    "i18n-provider.tsx no longer wraps the app in <DirectionProvider dir={…}> — every Radix primitive (slider, tabs, menus) silently reverts to LTR behaviour in Arabic",
  );
}

// 2. Progress: a translateX fill is LTR-only.
const progress = read("src/components/ui/progress.tsx");
if (/translateX\s*\(/.test(progress)) {
  failures.push(
    "progress.tsx draws its fill with translateX, which leaves the bar filled from the wrong side in RTL — fill by inline width instead",
  );
}
if (!/width:\s*`\$\{[^}]*\}%`/.test(progress)) {
  failures.push("progress.tsx no longer sets the indicator width as a percentage — the direction-agnostic fill is gone");
}

// 3. Switch: the checked thumb offset must flip in RTL.
const switchFile = read("src/components/ui/switch.tsx");
const checkedTranslate = switchFile.match(/data-\[state=checked\]:-?translate-x-\[[^\]]+\]/g) ?? [];
if (checkedTranslate.length === 0) {
  failures.push("switch.tsx has no data-[state=checked] translate for the thumb — did the primitive change shape?");
}
const guarded = checkedTranslate.filter(() => /rtl:[^\s"']*translate-x-/.test(switchFile));
if (checkedTranslate.length > 0 && guarded.length === 0) {
  failures.push(
    "switch.tsx moves the thumb with a physical translate and no `rtl:` counterpart, so in Arabic the knob travels away from the checked side",
  );
}

if (failures.length) {
  console.error(`\ntest:rtl-primitives — FAILED (${failures.length})\n`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log("ok: direction-sensitive primitives stay correct in RTL (provider, progress fill, switch thumb)");
