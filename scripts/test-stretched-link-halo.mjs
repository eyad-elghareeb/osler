#!/usr/bin/env node
/**
 * Regression guard: the coarse-pointer button halo in globals.css is
 * unlayered, so it outranks Tailwind's layered `after:` utilities.
 * Stretched-link card buttons (whole card clickable through
 * ::after inset-0) must carry .osler-stretched-link, whose unlayered
 * opt-out restores the card-sized hit area and static positioning.
 * Without it, most of every QBank/Library card was dead to touch
 * (Eyad, 2026-12-30: clicks needed multiple/long presses).
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const css = readFileSync("src/app/globals.css", "utf8");
let failures = 0;
const check = (ok, label) => {
  console.log(`${ok ? "OK " : "FAIL"} - ${label}`);
  if (!ok) failures += 1;
};

check(
  /button\.osler-stretched-link\s*\{\s*position:\s*static;/.test(css),
  "globals.css restores static positioning for stretched-link buttons",
);
check(
  /button\.osler-stretched-link::after\s*\{[^}]*translate:\s*none;[^}]*width:\s*auto;[^}]*height:\s*auto;/.test(css),
  "globals.css opt-out resets the halo geometry for stretched links",
);

function tsxFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return tsxFiles(path);
    return entry.name.endsWith(".tsx") ? [path] : [];
  });
}

let stretched = 0;
for (const file of tsxFiles("src")) {
  const source = readFileSync(file, "utf8");
  for (const match of source.matchAll(/after:absolute after:inset-0/g)) {
    stretched += 1;
    const before = source.slice(Math.max(0, match.index - 200), match.index);
    check(
      before.includes("osler-stretched-link"),
      `${file} stretched link carries .osler-stretched-link`,
    );
  }
}
check(stretched >= 5, `found the stretched-link cards (${stretched})`);

if (failures) {
  console.error(`stretched-link halo: ${failures} failure(s)`);
  process.exit(1);
}
console.log("OK  - stretched-link halo guard");
