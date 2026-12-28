#!/usr/bin/env node
/** UX/QC round 131 regression, from a real-browser review at desktop,
 * mobile and iPad widths, English and Arabic: the Library folder tree's
 * expand/collapse chevron was a role="button" span nested inside the row
 * <button> — invalid interactive nesting that screen readers announce as
 * a button inside a button — and its 18x18px box was the whole target,
 * far below the app's 44px finger minimum (AGENTS.md). The chevron is
 * now a sibling <button> whose ::after stretches the hit area to 44px
 * while negative margins keep the row layout exactly where it sat.
 * CLAIM: source: the component text named below, read from the working
 * tree; the browser measurements are in the PR. */
const CLAIM = "source: the component text named below, read from the working tree";
void CLAIM;
import { readFileSync } from "node:fs";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const failures = [];
const src = read("src/components/osler/folder-tree-nav.tsx");

/* No nested interactive: the chevron must not be a role="button" span. */
if (src.includes('role="button"')) {
  failures.push('folder-tree chevron: role="button" span is back — interactive nesting inside the row button');
}
if (src.includes("tabIndex={-1}")) {
  failures.push("folder-tree chevron: tabIndex={-1} keeps the expand control out of keyboard reach");
}

/* The chevron is a real button with the paired expand/collapse labels. */
for (const needle of [
  'aria-label={expanded ? t("common.collapse") : t("common.expand")}',
  "onClick={() => setExpanded((e) => !e)}",
]) {
  if (!src.includes(needle)) failures.push(`folder-tree chevron: missing ${JSON.stringify(needle)}`);
}

/* 44px hit area: 18px visual box + 13px ::after on every side. Round 133
 * moved the chevron to an overlay on the row button (the negative margins
 * had left the row padding as a dead zone); layout is held by the spacer
 * slot in the row button instead. */
if (!src.includes("after:absolute after:-inset-[13px]")) {
  failures.push("folder-tree chevron: 44px ::after hit area (after:-inset-[13px]) is missing");
}
if (!src.includes("absolute top-1/2 z-10 -translate-y-1/2 rounded-xs p-0.5")) {
  failures.push("folder-tree chevron: overlay position changed — row layout would move");
}

if (failures.length) {
  console.error(failures.join("\n"));
  process.exit(1);
}
console.log("ux-qc-131: ok");
