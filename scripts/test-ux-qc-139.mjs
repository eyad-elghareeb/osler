#!/usr/bin/env node
/** UX/QC round 139 regression, from a real-browser review at 390, 820
 * and 1280px, English and Arabic, of the surfaces that changed most
 * recently (admin question flags, AI settings, batches & semesters,
 * access, Question Bank entry, PDF shelf):
 *
 * - The AI instance tab's model selects overflowed their trigger at
 *   every width: Radix wraps the selected value in a plain span (no
 *   data-slot), that span is the trigger's flex item, and with the
 *   default `min-width: auto` it refused to shrink below the
 *   id-and-price line. Measured before the fix: chevron at x=410 on a
 *   390px phone, x=866 at 820px, and outside the trigger even at
 *   1280px, with the price text spilling over the card and the "On"
 *   checkbox. The trigger now lets its value span shrink, the model
 *   row truncates at every level, the feature grid columns are
 *   minmax(0,1fr), and the two-line value gets a trigger tall enough
 *   for it (54px, was a clipped 36px).
 * CLAIM: source: the component text named below, read from the
 * working tree; the browser measurements are in the PR. */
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

/* The value wrapper Radix renders must be allowed to shrink. */
const select = "src/components/ui/select.tsx";
has(select, "[&>span]:min-w-0 [&>span]:flex-1", "select value span can shrink");

const ai = "src/components/osler/settings/ai-provider-section.tsx";
/* The model row truncates instead of forcing its own width. */
has(ai, 'className="flex min-w-0 flex-1 flex-col overflow-hidden text-start"', "model row shrinks");
has(ai, 'className="min-w-0 truncate"', "model label truncates");
has(ai, 'className="model-option-meta min-w-0 truncate text-2xs text-muted-foreground"', "model id line truncates");
/* The feature card (re-laid-out in the Admin AI settings fix) keeps
 * the select in a min-w-0 column so min-content cannot size it. */
has(ai, 'className="space-y-3 rounded-xl border border-border/60 p-3 sm:p-4"', "feature card layout");
lacks(ai, "sm:grid-cols-[1fr_1fr_auto]", "no min-content feature columns");
/* Two-line model values get a trigger tall enough to hold them. */
has(ai, 'className="min-h-11 w-full min-w-0 data-[size=default]:h-auto [&_.model-option-meta]:hidden"', "feature model trigger fits two lines");
has(ai, 'className="min-h-11 min-w-0 flex-1 data-[size=default]:h-auto @min-[28rem]:max-w-xs [&_.model-option-meta]:hidden"', "fallback model trigger fits two lines");

if (failures.length) {
  console.error(failures.join("\n"));
  process.exit(1);
}
console.log("ux-qc-139: ok");
