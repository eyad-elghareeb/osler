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
import { readFileSync, readdirSync } from "node:fs";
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

// 4. Hub card chrome follows the UI direction, never the pack language.
//    A card root flipped by content lang (dir="rtl" + .osler-content-ar in an
//    English grid, or dirForContent in Arabic) swaps icon/actions against its
//    neighbours, points the chevron back into the card, reverses UI counts
//    ("questions 5", "stations 2") and truncates the title against its badge
//    (QC round 5, UX round 6). Content text carries dir="auto" instead.
const cardFiles = [
  "src/components/osler/qbank/content-tab.tsx",
  "src/components/osler/osce-studio/index.tsx",
  "src/components/osler/flashcard-studio/index.tsx",
  "src/components/osler/videos-studio/index.tsx",
];
for (const rel of cardFiles) {
  const src = read(rel);
  if (src.includes("osler-content-ar") || /dir=\{(isAr|node\.lang|lang)[^}]*\?\s*"rtl"/.test(src) || /dir=\{dirForContent\(lang\)\}/.test(src)) {
    failures.push(
      `${rel} flips a hub card by pack language — keep chrome on the UI direction and put dir="auto" on the title/description text only`,
    );
  }
}
if (/dir=\{a\.lang/.test(read("src/components/osler/library.tsx"))) {
  failures.push(
    "library.tsx flips an article row by article language — keep chrome on the UI direction and put dir=\"auto\" on the title only",
  );
}

// 5. A bare "@username" is bidi-unsafe: in Arabic the neutral "@" (and any
//    " · email" / " · date" after it) reorders to the far end — "@eyad ·
//    9/21/2026" rendered as "2026/9/eyad · 21@" on the admin users list
//    (UX round 8, ar 390). Isolate the handle in <bdi>, as the settings
//    account section already did; dir="auto" on the wrapper also counts.
const walkTsx = (dir) =>
  readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walkTsx(`${dir}/${e.name}`) : e.name.endsWith(".tsx") ? [`${dir}/${e.name}`] : [],
  );
for (const rel of walkTsx("src")) {
  for (const line of read(rel).split("\n")) {
    if (!/@\{[^}]*[Uu]sername/.test(line)) continue;
    if (line.includes("<bdi>@{") || line.includes('dir="auto"')) continue;
    failures.push(
      `${rel} renders a bare @username with no bidi isolation — wrap it in <bdi> so Arabic does not move the "@" to the far end: ${line.trim().slice(0, 100)}`,
    );
  }
}

// 6. Arabic letter-spacing: the html.osler-ar guard zeroes the
//    .tracking-* utilities, but label recipes that bake tracking in via
//    @apply or a raw declaration carry no such class — the page eyebrow
//    and stat-tile label (@apply tracking-wider), the section divider
//    (0.08em) and table heads (0.05em) disconnected Arabic letters on
//    every admin page. Pin the recipe selectors in the guard, and ban
//    arbitrary tracking-[…] utilities (they bypass the guard the same
//    way) outside the two mono code inputs, where spaced digits are the
//    point and no Arabic joins exist.
const globals = read("src/app/globals.css");
const arGuard = globals.slice(globals.indexOf("html.osler-ar .tracking-tighter"));
for (const selector of [
  ".osler-page-header__eyebrow",
  ".osler-stat-tile__label",
  ".osler-section-divider__label",
  ".osler-table th",
  ".osler-tabbar-item",
]) {
  if (!arGuard.includes(`html.osler-ar ${selector}`)) {
    failures.push(
      `globals.css Arabic guard no longer covers ${selector} — its baked-in letter-spacing disconnects Arabic letters; add it to the html.osler-ar letter-spacing: 0 list`,
    );
  }
}
const TRACKING_ALLOWLIST = new Set([
  "src/components/osler/settings/account-section.tsx",
  "src/components/osler/login-screen.tsx",
]);
for (const rel of walkTsx("src")) {
  if (TRACKING_ALLOWLIST.has(rel)) continue;
  if (/tracking-\[/.test(read(rel))) {
    failures.push(
      `${rel} uses an arbitrary tracking-[…] utility, which bypasses the html.osler-ar letter-spacing guard — use a named tracking-* utility instead`,
    );
  }
}

if (failures.length) {
  console.error(`\ntest:rtl-primitives — FAILED (${failures.length})\n`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log("ok: direction-sensitive primitives stay correct in RTL (provider, progress fill, switch thumb, hub card chrome, @username bidi isolation, Arabic letter-spacing recipes)");
