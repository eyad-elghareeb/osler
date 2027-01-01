#!/usr/bin/env node
/** UX/QC round 141 regression (round 4 of the 2027-01-01 general QC),
 * from a real-browser measured sweep at 412/820/1440px, EN/AR,
 * light/dark over the student hubs (51 DOM measurements + targeted
 * hit-testing; no horizontal overflow, no unnamed controls, no
 * console errors). Two defect classes were measured:
 *
 * - The global :focus-visible fallback outline in globals.css
 *   outranked explicit focus-visible:outline-none opt-outs, painting
 *   a second square frame around stretched-link card titles (whose
 *   indicator is the ::after ring) and protruding from the rounded
 *   composite search field. The fallback now respects the opt-out;
 *   composite search fields (global search, admin palette, lab
 *   values) ring their wrapper on focus-within instead, and the
 *   segmented dialog toggles that relied on the fallback carry an
 *   inset ring.
 * - The 44px coarse-pointer hit halo is stolen by neighbours in
 *   stacked/wrapped rows, so the effective finger target was the
 *   row pitch: settings sidebar rows 38px, library tree rows 33px,
 *   tracker filter chips 40px, login link buttons 36px and the
 *   shared-device checkbox row 18px (elementFromPoint sampling).
 *   Those rows now carry .osler-touch-target, a real 44px minimum
 *   under a coarse pointer; fine-pointer layout is unchanged.
 * CLAIM: source: the component and stylesheet text named below, read
 * from the working tree; the browser measurements are in the PR. */
const CLAIM = "source: the component and stylesheet text named below, read from the working tree";
void CLAIM;
import { readFileSync } from "node:fs";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const failures = [];
const has = (path, needle, label) => {
  if (!read(path).includes(needle)) failures.push(`${label}: ${path} is missing ${JSON.stringify(needle)}`);
};
const count = (path, needle, want, label) => {
  const got = read(path).split(needle).length - 1;
  if (got !== want) failures.push(`${label}: ${path} has ${got} of ${JSON.stringify(needle)}, want ${want}`);
};

/* The focus fallback respects an explicit opt-out. */
has(
  "src/app/globals.css",
  ':focus-visible:not([class*="focus-visible:ring"]):not([class*="focus:ring"]):not([class*="focus-visible:outline-none"]):not(.osler-calculator-surface)',
  "focus fallback guard",
);

/* Composite search fields ring the wrapper, not the bare input. */
has("src/components/osler/global-search-panel.tsx", "focus-within:ring-2 focus-within:ring-primary/20", "search wrapper ring");
has("src/components/osler/global-search-panel.tsx", "bg-transparent outline-none focus-visible:outline-none", "search input opt-out");
has("src/components/osler/admin/admin-command-palette.tsx", "focus-within:border-primary", "admin palette wrapper focus");
has("src/components/osler/lab-values.tsx", "focus-within:border-primary/40 focus-within:ring-2", "lab search wrapper ring");

/* Segmented dialog toggles carry their own inset ring. */
count("src/components/osler/flashcard-session-dialog.tsx", "focus-visible:ring-inset", 2, "flashcard order toggles");
count("src/components/osler/session-start-dialog.tsx", "focus-visible:ring-inset", 2, "qbank order toggles");

/* Stacked/wrapped rows get a real 44px coarse-pointer minimum. */
has("src/components/osler/settings/index.tsx", "min-h-9 py-1.5 px-3 rounded-md text-sm font-medium flex items-center gap-2 transition-colors osler-touch-target", "settings sidebar rows");
has("src/components/osler/folder-tree-nav.tsx", "min-h-8 w-full min-w-0 items-center gap-2 px-3 py-1.5 text-start focus:outline-none osler-touch-target", "folder tree rows");
count("src/components/osler/library.tsx", "size-7 rounded-md flex items-center justify-center transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 osler-touch-target", 2, "library sidebar tab buttons");
has("src/components/osler/library.tsx", "font-serif text-xs font-bold leading-none transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 osler-touch-target", "library notion tab button");
has("plugins/study-tracker/src/study-tracker-page.tsx", "min-h-8 items-center gap-1.5 rounded-full border px-3 py-1 text-xs transition-colors osler-touch-target", "tracker filter chips");
count("plugins/study-tracker/src/study-tracker-page.tsx", 'className="osler-touch-target"', 3, "tracker header actions");
has("src/components/osler/login-screen.tsx", '<label htmlFor="shared-device" className="flex min-h-11 items-center gap-2', "shared-device checkbox row");
count("src/components/osler/login-screen.tsx", 'variant="link" size="sm" className="osler-touch-target"', 6, "login link buttons");
has("src/components/osler/login-screen.tsx", 'variant="link" size="sm" className="osler-touch-target px-0"', "login request-access button");
has("src/components/osler/global-search-panel.tsx", "rounded-full bg-muted osler-touch-target", "search clear button");
has("src/components/osler/lab-values.tsx", "rounded-full bg-muted osler-touch-target", "lab clear button");

if (failures.length) {
  console.error(`test-ux-qc-141: ${failures.length} failure(s)`);
  for (const failure of failures) console.error(`  ${failure}`);
  process.exit(1);
}
console.log("test-ux-qc-141: OK");
