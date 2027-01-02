#!/usr/bin/env node
/**
 * UX round 5 (admin/cohort/settings/onboarding) guard.
 *
 * Measured before (412/820/1440, EN/AR, light/dark, stubbed admin):
 * every workspace page named the batch three times — top-bar chip,
 * breadcrumb root, and an eyebrow that also swallowed the page's own
 * eyebrow — and the cohort listbox, sidebar
 * toggle, users filter disclosure and AI advanced disclosure all
 * announced aria-expanded with no aria-controls naming what they
 * expand. Onboarding announced "Step X of 10" as two identical
 * groups and never as progress.
 */
import { readFileSync } from "node:fs";

const CLAIM = "source: the admin/onboarding/settings component text named below, read from the working tree";
void CLAIM;

const failures = [];
const read = (f) => readFileSync(f, "utf8");
const check = (name, ok) => { if (!ok) failures.push(name); };

// One identity per page: breadcrumb root carries the batch, the
// eyebrow slot belongs to the page again.
const frame = read("src/components/osler/admin/admin-page-frame.tsx");
check("page frame does not duplicate the batch as eyebrow", !frame.includes("eyebrow={rootLabel"));
check("page frame passes the page eyebrow through", frame.includes("eyebrow={eyebrow}"));

// Every disclosure in scope names the region it expands.
const pairs = [
  ["src/components/osler/admin/cohort-control.tsx", "aria-controls={open ? `${listId}-listbox` : undefined}", 'id={`${listId}-listbox`}'],
  ["src/components/osler/admin/admin-shell.tsx", 'aria-controls={isMobile ? (mobileNavOpen ? "admin-mobile-nav" : undefined) : "admin-sidebar"}', 'id="admin-sidebar"'],
  ["src/components/osler/admin/admin-shell.tsx", 'aria-controls={moreOpen ? "admin-mobile-nav" : undefined}', 'id="admin-mobile-nav"'],
  ["src/components/osler/admin/users-table.tsx", 'aria-controls="admin-users-filters"', 'id="admin-users-filters"'],
  ["src/components/osler/settings/ai-provider-section.tsx", "aria-controls={advancedOpen ? `ai-feature-advanced-${feature}` : undefined}", "id={`ai-feature-advanced-${feature}`}"],
];
for (const [file, controls, id] of pairs) {
  const src = read(file);
  check(`${file} wires aria-controls`, src.includes(controls));
  check(`${file} renders the controlled id`, src.includes(id));
}

// Onboarding progress is a progressbar with values, once.
const wizard = read("src/components/osler/onboarding/onboarding-wizard.tsx");
check("onboarding progress is a progressbar", wizard.includes('role="progressbar"'));
check("onboarding progress carries values", wizard.includes("aria-valuenow={index + 1}") && wizard.includes("aria-valuemax={total}"));
check(
  "onboarding progress label is not duplicated as a group",
  (wizard.match(/role="group"/g) ?? []).length === 1,
);

if (failures.length) {
  for (const f of failures) console.error(`FAIL ${f}`);
  process.exit(1);
}
console.log("ok: batch named once per page, disclosures name their region, onboarding progress is a progressbar");
