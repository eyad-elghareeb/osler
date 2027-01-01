#!/usr/bin/env node
/** UX round 2027-01-02 regressions, from a measured browser audit at
 * 412/820/1280, EN/AR, light/dark (local static export, stubbed Worker):
 * dashboard edit controls were 24px at 24-26px pitch on phone (32px at
 * 32-36px pitch above sm), so their 44px coarse-pointer halos overlapped
 * and stole each other's taps; Settings > Plugins cards went two-column
 * from sm while the settings sidebar still eats the width, squeezing
 * name/meta to 98px at 820px Arabic and truncating version/trust away;
 * library sidebar tabs were 28px at 30px pitch on fine pointers; four
 * Arabic strings glued the conjunction onto a Latin word.
 * CLAIM: source: the component and dictionary text named below, read
 * from the working tree; the browser measurements are in the PR. */
const CLAIM = "source: the component and dictionary text named below, read from the working tree";
void CLAIM;
import { readFileSync } from "node:fs";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const failures = [];
const count = (path, needle, want, label) => {
  const got = read(path).split(needle).length - 1;
  if (got !== want) failures.push(`${label}: ${path} has ${got}x ${JSON.stringify(needle)}, want ${want}`);
};
const lacks = (path, needle, label) => {
  if (read(path).includes(needle)) failures.push(`${label}: ${path} still contains ${JSON.stringify(needle)}`);
};

/* Dashboard edit toolbar: 32px base, 36px once the card container fits it. */
count("src/components/osler/dashboard.tsx", "@[200px]:size-9", 3, "dash edit control size");
lacks("src/components/osler/dashboard.tsx", "size-6 cursor-grab", "dash drag not 24px");

/* Plugin cards: two columns only from lg; name clamps, meta wraps. */
count("src/components/osler/settings/plugins-section.tsx", "grid gap-2 lg:grid-cols-2", 2, "plugin card grid");
count("src/components/osler/settings/plugins-section.tsx", "line-clamp-2 text-sm font-semibold leading-snug", 2, "plugin name clamp");
lacks("src/components/osler/settings/plugins-section.tsx", 'className="truncate text-xs text-muted-foreground"', "plugin meta not truncated");

/* Library sidebar tabs: 32px on fine pointers (coarse keeps 44px target). */
count("src/components/osler/library.tsx", "size-8 rounded-md flex items-center justify-center transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 osler-touch-target", 2, "library tab size");
count("src/components/osler/library.tsx", "size-8 rounded-md flex items-center justify-center font-serif", 1, "library third tab size");

/* Arabic/Latin: the conjunction is never glued straight onto a Latin
 * word in the Arabic dictionary (it takes a space, as elsewhere). */
if (/و[A-Za-z]/.test(read("src/lib/osler/i18n/ar.ts")))
  failures.push("arabic waw glued to a Latin word in ar.ts");

if (failures.length) {
  console.error(failures.join("\n"));
  process.exit(1);
}
console.log("ux-20270102: ok");
