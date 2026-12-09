#!/usr/bin/env node
/**
 * iOS status-bar strip audit — `npm run audit:ios-strip`.
 *
 * The blur workaround (src/lib/osler/native/ios-pwa-blur.ts) paints a fixed strip
 * over the status-bar band in an installed iOS PWA. Two things went wrong with
 * how it got its colour and its height, and this checks both, because neither is
 * visible without a notched iPhone in standalone mode:
 *
 *  1. The colour was guessed in CSS. `html:has(.uworld-experience)` painted the
 *     strip UWorld blue whenever a UWorld runner existed anywhere in the tree,
 *     not when a UWorld bar was what it covered, and `--uworld-bar` was declared
 *     nowhere so the rule fell through to a literal. The rule now: the surface at
 *     the top publishes the colour it actually resolved to, and the strip reads
 *     only that.
 *  2. The strip's height was `--osler-top-inset`, the same variable content pads
 *     by, so the strip and the content could not move independently.
 *
 * Usage: node scripts/audit-ios-strip-surface.mjs [root]
 */
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const root = process.argv[2] ?? ".";
const failures = [];
const ok = [];

function check(name, condition, detail) {
  if (condition) ok.push(name);
  else failures.push(`${name}${detail ? `\n    ${detail}` : ""}`);
}

const cssPath = join(root, "src/app/globals.css");
const modulePath = join(root, "src/lib/osler/native/top-surface.ts");
const uworldPath = join(root, "src/components/osler/qbank/uworld/uworld-view.tsx");
const quizPath = join(root, "src/components/osler/qbank/quiz-view.tsx");

if (!existsSync(cssPath)) {
  console.error(`no globals.css under ${root}`);
  process.exit(2);
}
const css = readFileSync(cssPath, "utf8");

/** The `.osler-ios-pwa-blur-fix` rule body. */
const stripRule = css.match(/\.osler-ios-pwa-blur-fix\s*\{([^}]*)\}/);
check("the strip rule exists", !!stripRule);
const strip = stripRule?.[1] ?? "";

check(
  "the strip paints the published surface colour",
  /background:\s*var\(--osler-top-surface\b/.test(strip),
  strip.split("\n").find((l) => l.includes("background"))?.trim(),
);
check(
  "the strip's height is its own variable, not the content inset",
  /height:\s*var\(--osler-strip-height\b/.test(strip),
  strip.split("\n").find((l) => l.includes("height"))?.trim(),
);
check(
  "the strip height is declared with the blur fix flag",
  /html\[data-ios-pwa-blur-fix="on"\]\s*\{[^}]*--osler-strip-height:/.test(css),
);
check(
  "no rule keys the strip colour on a surface's class",
  !/:has\(\.uworld-experience[^)]*\)[^{]*\{[^}]*--osler-strip-bg/.test(css) &&
    !/:has\(\[data-walkthrough[^)]*\)[^{]*\{[^}]*--osler-strip-bg/.test(css),
  "a :has() rule still sets the strip colour",
);
check("the strip no longer reads --uworld-bar", !/--uworld-bar/.test(css));
check("the strip no longer reads --osler-strip-bg", !/--osler-strip-bg/.test(css));

check("the publisher module exists", existsSync(modulePath));
const mod = existsSync(modulePath) ? readFileSync(modulePath, "utf8") : "";
check(
  "the publisher writes and clears --osler-top-surface",
  /--osler-top-surface/.test(mod) &&
    /setProperty\(TOP_SURFACE_VAR/.test(mod) &&
    /removeProperty\(TOP_SURFACE_VAR/.test(mod),
);
check(
  "the publisher reads the surface's computed colour",
  /getComputedStyle\(/.test(mod) && /backgroundColor/.test(mod),
);
check(
  "a theme flip while mounted republishes",
  /MutationObserver/.test(mod) && /attributeFilter/.test(mod),
  "no observer on the root's theme attributes",
);

for (const [name, file] of [
  ["the UWorld runner bar", uworldPath],
  ["the quiz session bar", quizPath],
]) {
  const src = existsSync(join(root, file)) ? readFileSync(join(root, file), "utf8") : "";
  check(`${name} publishes its colour`, /useTopSurfaceColor\(/.test(src), file);
  check(
    `${name} declares the dependencies that change its colour`,
    /useTopSurfaceColor\([A-Za-z0-9_]+, \[[^\]]*\]\)/.test(src),
    file,
  );
}

for (const name of ok) console.log(`  ok   ${name}`);
if (failures.length) {
  console.log("");
  for (const failure of failures) console.log(`  FAIL ${failure}`);
  console.log(`\n${failures.length} of ${ok.length + failures.length} checks failed`);
  process.exit(1);
}
console.log(`\nall ${ok.length} checks passed`);
