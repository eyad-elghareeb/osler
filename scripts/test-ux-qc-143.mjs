#!/usr/bin/env node
/**
 * QC round (student surfaces) guard: every disclosure names its region.
 *
 * Measured before: student disclosures across the dashboard, QBank,
 * Library, exam player and onboarding announced aria-expanded with no
 * aria-controls naming what they expand — the same defect UX round 5
 * fixed for admin/cohort/settings (test-ux-qc-142), left standing on
 * the student side. A screen-reader student heard "expanded" with no
 * way to jump to the region that appeared.
 *
 * The pattern follows the codebase's own precedents: combobox and the
 * settings AI section point aria-controls at the region only while it
 * is mounted; the onboarding goal step keeps its region in the DOM so
 * the reference never dangles. Each pair below pins both halves — the
 * control's aria-controls and the region's id — so removing either
 * side fails here instead of silently un-wiring the disclosure.
 */
import { readFileSync } from "node:fs";

const CLAIM = "source: the student component text named below, read from the working tree";
void CLAIM;

const failures = [];
const read = (f) => readFileSync(f, "utf8");
const check = (name, ok) => { if (!ok) failures.push(name); };

// [file, aria-controls wiring, region id]
const pairs = [
  // Dashboard daily-goal custom target (mirrors onboarding goal-step).
  ["src/components/osler/daily-goal-dialog.tsx", 'aria-controls="daily-goal-custom"', 'id="daily-goal-custom"'],
  // Library mobile folder card.
  ["src/components/osler/library.tsx", "aria-controls={!isCollapsed ? regionId : undefined}", "id={regionId}"],
  // Folder tree shared by Library/Notes: chevron and row both expand.
  ["src/components/osler/folder-tree-nav.tsx", "aria-controls={expanded ? regionId : undefined}", "id={regionId}"],
  ["src/components/osler/folder-tree-nav.tsx", "aria-controls={isBranch && expanded ? regionId : undefined}", "id={regionId}"],
  // QBank results mastery bucket.
  ["src/components/osler/qbank/results-view.tsx", "aria-controls={open ? regionId : undefined}", "id={regionId}"],
  // QBank review: per-row explanation and per-group collapse.
  ["src/components/osler/qbank/review-tab.tsx", "aria-controls={whyId}", "id={whyId}"],
  ["src/components/osler/qbank/review-tab.tsx", "aria-controls={!isCollapsed ? `review-group-${groupIndex}` : undefined}", "id={`review-group-${groupIndex}`}"],
  // QBank tracker behaviour card.
  ["src/components/osler/qbank/tracker-tab.tsx", 'aria-controls={behaviourOpen ? "tracker-behaviour" : undefined}', 'id="tracker-behaviour"'],
  // D1 bank subtopics (index ids: topic names carry spaces/Arabic,
  // which would split the IDREF list).
  ["src/components/osler/qbank/d1-custom-builder.tsx", "aria-controls={expanded ? `d1-subtopics-${bankPos}-${topicIndex}` : undefined}", "id={`d1-subtopics-${bankPos}-${topicIndex}`}"],
  // Session-start chapters (both auto-preview and manual-grid branches
  // carry the id; only one mounts at a time).
  ["src/components/osler/session-start-dialog.tsx", 'aria-controls={chaptersOpen ? "launch-chapters-region" : undefined}', 'id="launch-chapters-region"'],
  // AI assistant settings panel.
  ["src/components/osler/ai-assistant.tsx", 'aria-controls={showSettings ? "ai-assistant-settings" : undefined}', 'id="ai-assistant-settings"'],
  // Cohort switcher semester list.
  ["src/components/osler/cohort-switcher.tsx", "aria-controls={isExpanded ? `cohort-semesters-${cohort.cohortId}` : undefined}", "id={`cohort-semesters-${cohort.cohortId}`}"],
  // Exam/quiz proximity sidebar: rail toggle and footer toggle.
  ["src/components/osler/qbank/quiz-view.tsx", 'aria-controls="qbank-proximity-panel"', 'id="qbank-proximity-panel"'],
  // Shared AnimatedDisclosure primitive (session-start filters, settings).
  ["src/components/osler/ui-primitives/overlays.tsx", "aria-controls={open ? regionId : undefined}", "id={regionId}"],
  // PDF reader annotation bar menu + colour palette popups.
  ["src/components/osler/pdf-reader/annotations-bar.tsx", 'aria-controls={menu ? "pdf-annotations-menu" : undefined}', 'id="pdf-annotations-menu"'],
  ["src/components/osler/pdf-reader/annotations-bar.tsx", 'aria-controls={palette ? "pdf-annotations-palette" : undefined}', 'id="pdf-annotations-palette"'],
  // Onboarding theme families.
  ["src/components/osler/onboarding/theme-step.tsx", 'aria-controls="onboarding-theme-families"', 'id="onboarding-theme-families"'],
];
for (const [file, controls, id] of pairs) {
  const src = read(file);
  check(`${file} wires ${controls}`, src.includes(controls));
  check(`${file} renders ${id}`, src.includes(id));
}

// The proximity panel has two toggles; both must name the region.
const quiz = read("src/components/osler/qbank/quiz-view.tsx");
check(
  "both proximity toggles name the panel",
  (quiz.match(/aria-controls="qbank-proximity-panel"/g) ?? []).length === 2,
);
// The chapters region id appears on both AnimatePresence branches.
const launch = read("src/components/osler/session-start-dialog.tsx");
check(
  "both chapters branches carry the region id",
  (launch.match(/id="launch-chapters-region"/g) ?? []).length === 2,
);

if (failures.length) {
  for (const f of failures) console.error(`FAIL ${f}`);
  process.exit(1);
}
console.log("ok: student disclosures name their region (dashboard, library, qbank, exam player, onboarding)");
