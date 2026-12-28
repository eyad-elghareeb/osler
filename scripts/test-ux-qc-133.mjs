#!/usr/bin/env node
/** UX/QC round 133 regression: splitting the Library folder chevron into a
 * sibling button (round 131) left the row's padding and indent on the
 * wrapping <div> and the leaf FileText icon outside any button, so the row
 * button itself shrank from the full 32px row to its 20px text line and
 * the padding/icon were dead zones that looked tappable but did nothing.
 * The row button now owns the whole row box (min-h-8, padding and indent
 * on the button, leaf icon inside it) and the chevron overlays its slot,
 * keeping its 44px ::after hit area and the exact same visual geometry.
 * Adjacent cosmetic from the same review: the onboarding goal step's
 * custom-target toggle carried aria-controls pointing at an input that
 * only exists while expanded; the controlled region now stays in the DOM.
 * CLAIM: source: the component text named below, read from the working
 * tree; the browser measurements are in the PR. */
const CLAIM = "source: the component text named below, read from the working tree";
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

const tree = "src/components/osler/folder-tree-nav.tsx";
/* Row button owns the full row: height floor, padding, indent. */
has(tree, "flex min-h-8 w-full min-w-0 items-center gap-2 px-3 py-1.5", "row button is the whole 32px row");
has(tree, "style={{ paddingInlineStart: `${12 + depth * 16}px` }}", "indent sits on the row button, not a dead wrapper");
/* Leaf icon inside the button; branch keeps a spacer for the chevron slot. */
has(tree, "<FileText", "leaf icon rendered");
has(tree, '<span aria-hidden className="size-3.5 shrink-0" />', "chevron slot spacer holds the layout");
/* Chevron overlays the row button, 44px hit area intact, above the row. */
has(tree, "absolute top-1/2 z-10 -translate-y-1/2 rounded-xs p-0.5", "chevron overlays its slot");
has(tree, "after:absolute after:-inset-[13px]", "chevron 44px hit area");
lacks(tree, "-m-0.5", "negative-margin layout hack is gone with the overlay");
/* The wrapper no longer carries padding that would be a dead zone. */
lacks(tree, '"relative w-full rounded-lg text-sm transition-colors",\n          "hover:bg-muted/60 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-primary/30",\n          node.uid === selected\n            ? "bg-primary/10 text-foreground font-medium"\n            : "text-foreground",\n        )}\n        style=', "wrapper carries no padding style");

const goal = "src/components/osler/onboarding/goal-step.tsx";
has(goal, '<div id="onboarding-goal-custom">', "controlled region always in the DOM");
has(goal, 'aria-controls="onboarding-goal-custom"', "toggle controls the region");

if (failures.length) {
  console.error(failures.join("\n"));
  process.exit(1);
}
console.log("ux-qc-133: ok");
