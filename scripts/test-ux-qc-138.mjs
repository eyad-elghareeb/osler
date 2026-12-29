#!/usr/bin/env node
/** UX/QC round 138 regression, from a real-browser review at 390, 820,
 * 1024 and 1280px, English and Arabic, of the surfaces that changed
 * most recently (signup batch picker, Content question-bank card,
 * admin Content/Health/Pipeline/profile menu, AI settings, question
 * flags, design tokens):
 *
 * - Admin Content at tablet widths crushed its three panes: the side
 *   panes are percentages of the width left after the 240px admin
 *   sidebar, so at 820px the category rail was ~90px (labels cut to
 *   one letter) and at 1024px still truncated every category. The
 *   explorer grid also keyed its column count off the viewport, not
 *   the pane, so tiles were ~80px and "Flashcards" broke mid-word.
 *   Side panes now appear only at xl, where they measure full width;
 *   below that the existing sheets serve them, and the grid steps
 *   2/3/4/5/6 across sm/lg/xl/2xl.
 * - The Content search button hid its label below lg and the status
 *   bar refresh hid its label below sm, leaving both with no
 *   accessible name on phones (the refresh had only a title). Both
 *   now carry an aria-label in both languages via the existing keys.
 * - Health rendered a large clock skew as a raw second count
 *   ("+723860s"); it now reads in the largest whole unit.
 * - The e2e world had no stub for three routes the reviewed surfaces
 *   call - signup cohorts, username availability, admin tokens - so
 *   the Agents tab and the register form logged 404s in the suite and
 *   the batch picker could never appear there.
 * CLAIM: source: the component, panel and stub text named below, read
 * from the working tree; the browser measurements are in the PR. */
const CLAIM = "source: the component, panel and stub text named below, read from the working tree";
void CLAIM;
import { readFileSync } from "node:fs";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const failures = [];
const has = (path, needle, label) => {
  if (!read(path).includes(needle)) failures.push(`${label}: ${path} is missing ${JSON.stringify(needle)}`);
};
const lacks = (path, needle, label) => {
  if (read(path).includes(needle)) failures.push(`${label}: ${path} still contains ${JSON.stringify(needle)}`);
};

const studio = "src/components/osler/admin/content-studio/content-studio.tsx";
/* Side panes only where they fit; sheets below xl. */
has(studio, 'className="hidden xl:flex min-h-0 bg-card/30"', "rail/detail panes wait for xl");
lacks(studio, 'className="hidden md:flex min-h-0 bg-card/30"', "no md side panes");
has(studio, '<ResizableHandle className="hidden xl:flex" />', "handles follow the panes");
has(studio, "window.innerWidth < 1280", "pane toggles open sheets below xl");
lacks(studio, "window.innerWidth < 768", "no md sheet threshold left");
/* Status-bar refresh keeps its name when the label hides. */
has(studio, 'aria-label={t("admin.studio.refresh")}', "status refresh is named");

const toolbar = "src/components/osler/admin/content-studio/explorer-toolbar.tsx";
has(toolbar, 'aria-label={t("admin.studio.searchModal.title")}', "search button is named below lg");

const explorer = "src/components/osler/admin/content-studio/file-explorer.tsx";
has(explorer, "grid-cols-[repeat(auto-fill,minmax(min(100%,224px),224px))]", "fixed medium cards fit as many as the pane allows");
lacks(explorer, "md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6", "no viewport-crushed grid");

const health = "src/components/osler/admin/health-panel.tsx";
has(health, "formatSkew(skewSec, lang)", "clock skew is humanised");
lacks(health, '${skewSec}s`', "no raw second count");

const world = "scripts/e2e/lib/world.mjs";
has(world, '"/v1/auth/signup-cohorts"', "world stubs signup cohorts");
has(world, '"/v1/auth/username-available"', "world stubs username availability");
has(world, '"/v1/admin/tokens"', "world stubs admin tokens");

if (failures.length) {
  console.error(failures.join("\n"));
  process.exit(1);
}
console.log("ux-qc-138: ok");
