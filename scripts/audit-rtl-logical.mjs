#!/usr/bin/env node
/**
 * RTL logical-property audit — `npm run audit:rtl-logical`.
 *
 * The Arabic UI mirrors the whole app through `dir="rtl"`. A physical class
 * (`text-left`, `rounded-tl-sm`, `pl-4`, `ml-auto`, `border-l-2`) keeps
 * pointing at the left in both directions, so it lands on the wrong side once
 * the layout flips: a button whose label should start at the reading edge
 * starts at the far edge, and a chat bubble's flat corner sits on the wrong
 * side of the bubble.
 *
 * Tailwind v4 ships the logical equivalents (`text-start`, `rounded-ss-*`,
 * `ps-*`, `ms-auto`, `border-s-*`) and they compile to exactly the physical
 * property in LTR, so converting is a no-op in English and a fix in Arabic.
 *
 * Scope: `src/components/osler` and `src/app` by default (pass a different
 * root as argv[2]). `src/components/ui` is skipped on purpose: those are
 * shadcn vendor files whose drawer/sheet APIs name a physical side
 * (`data-[vaul-drawer-direction=right]`), so their physical classes follow
 * their own prop rather than the document direction.
 *
 * A line that genuinely needs a physical side can opt out with the comment
 * `rtl-physical-ok` on the same line.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const roots = process.argv[2] ? [process.argv[2]] : ["src/components/osler", "src/app", "plugins"];
const OPT_OUT = "rtl-physical-ok";

const RULES = [
  [/\btext-left\b/g, "text-start", "text aligns to the reading start edge"],
  [/\btext-right\b/g, "text-end", "text aligns to the reading end edge"],
  [/\brounded-tl-/g, "rounded-ss-", "top-start corner"],
  [/\brounded-tr-/g, "rounded-se-", "top-end corner"],
  [/\brounded-bl-/g, "rounded-es-", "bottom-start corner"],
  [/\brounded-br-/g, "rounded-ee-", "bottom-end corner"],
  [/\bml-auto\b/g, "ms-auto", "auto margin on the start side"],
  [/\bmr-auto\b/g, "me-auto", "auto margin on the end side"],
  [/\bpl-\d/g, "ps-", "padding on the start side"],
  [/\bpr-\d/g, "pe-", "padding on the end side"],
  [/\bborder-l-\d/g, "border-s-", "border on the start side"],
  [/\bborder-r-\d/g, "border-e-", "border on the end side"],
];

const files = [];
const walk = (dir) => {
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full);
    else if (/\.(tsx|ts)$/.test(entry)) files.push(full);
  }
};
for (const root of roots) walk(root);

const hits = [];
for (const file of files) {
  const lines = readFileSync(file, "utf8").split("\n");
  lines.forEach((line, index) => {
    if (line.includes(OPT_OUT)) return;
    for (const [pattern, replacement, why] of RULES) {
      const found = line.match(pattern);
      if (!found) continue;
      hits.push(
        `${relative(process.cwd(), file)}:${index + 1}  ${[...new Set(found)].join(", ")} -> ${replacement}  (${why})`,
      );
    }
  });
}

if (hits.length === 0) {
  console.log(`ok: no physical direction classes in ${roots.join(", ")} (${files.length} files)`);
  process.exit(0);
}

console.error(`Physical direction classes in an RTL-aware UI (${hits.length}):`);
for (const hit of hits) console.error("  " + hit);
console.error(
  `\nUse the logical class, or add "${OPT_OUT}" to the line when the physical side is intentional.`,
);
process.exit(1);
