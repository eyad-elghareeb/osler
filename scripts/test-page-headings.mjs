#!/usr/bin/env node
/**
 * The page-heading + singular-count gate: `npm run test:page-headings`.
 *
 * A 2026-12-27 UX/QC browser round (105 screens, mobile/desktop, ar/en)
 * found four surfaces with no <h1> at all — the Library hub, the mobile
 * Settings home, the mobile Admin Settings home, and the Content Studio's
 * click-to-load gate — so a screen reader landed on a page with no title
 * heading. The same round found the Content Studio printing "1 items" on
 * its folder tiles, category rail and status bar.
 *
 * This pins the fixes at the source level, the way the other static gates
 * do: each surface keeps its (sr-only where the design has no visible
 * header) h1, and the studio count labels keep their singular forms in
 * both languages with the call sites choosing them at exactly one.
 *
 * CLAIM: source: library.tsx, settings/index.tsx, admin/settings/page.tsx
 * and content-studio.tsx contain the h1 elements named below, and the
 * en/ar admin dictionaries and studio call sites contain the singular
 * item-count keys and choices named below.
 *
 * A follow-up round (184 screens, mobile/tablet/desktop, ar/en, plus
 * admin load-data and keyboard flows) found the raw-file editor with no
 * h1, a second nested <main> in the Library (desktop/tablet) and quiz
 * view, aria-controls pointing at panels that are not in the DOM (QBank
 * inactive tabs, the closed admin-assistant launcher, the closed
 * combobox), a search palette whose highlighted row was visual only,
 * and the tickets header printing "undefined" when openCount was absent.
 * Those pins live below too.
 */
const CLAIM = "source: library.tsx, settings/index.tsx, admin/settings/page.tsx and content-studio.tsx contain the h1 elements named below, and the en/ar admin dictionaries and studio call sites contain the singular item-count keys and choices named below";
void CLAIM;
import fs from "node:fs";

let failures = 0;
const check = (name, ok, detail) => {
  if (!ok) { failures++; console.log(`  FAIL ${name}${detail ? `: ${detail}` : ""}`); }
};
const read = (p) => fs.readFileSync(p, "utf8");

// ── One h1 per surface ──────────────────────────────────────────────────
const headings = [
  // Library hub: mobile and desktop layouts, suppressed while an article
  // is open so the article title stays the single h1 in the reader.
  ["src/components/osler/library.tsx", '{!activeFile && <h1 className="sr-only">{t("library.title")}</h1>}', 2],
  // Student Settings mobile home: visible h1, same treatment as Admin
  // Settings below — phone students get the page title sighted.
  ["src/components/osler/settings/index.tsx", '<h1 className="px-1 pb-1 text-xl font-bold tracking-tight">{t("settings.title")}</h1>', 1],
  // Admin Settings mobile home: visible h1 since the anti-slop round —
  // phone admins get the page title sighted, not sr-only plus an eyebrow.
  ["src/app/admin/settings/page.tsx", '<h1 className="px-1 pb-1 text-xl font-bold tracking-tight">{t("admin.settings.title")}</h1>', 1],
  // Content Studio: gate, R2-empty and loaded workspace.
  ["src/components/osler/admin/content-studio/content-studio.tsx", '<h1 className="sr-only">{t("admin.nav.content")}</h1>', 3],
];
for (const [file, needle, count] of headings) {
  const found = read(file).split(needle).length - 1;
  check(`${file} keeps ${count} page h1(s)`, found === count, `found ${found}`);
}

// ── Singular item counts ────────────────────────────────────────────────
for (const [file, one] of [
  ["src/lib/osler/i18n/en-admin.ts", '"admin.studio.itemsOne": "1 item"'],
  ["src/lib/osler/i18n/en-admin.ts", '"admin.studio.statusBar.itemsOne": "1 item"'],
  ["src/lib/osler/i18n/ar-admin.ts", '"admin.studio.itemsOne": "عنصر واحد"'],
  ["src/lib/osler/i18n/ar-admin.ts", '"admin.studio.statusBar.itemsOne": "عنصر واحد"'],
]) {
  check(`${file} has ${one}`, read(file).includes(one));
}
for (const [file, needle] of [
  ["src/components/osler/admin/content-studio/category-rail.tsx", 'totalCount === 1 ? t("admin.studio.itemsOne")'],
  ["src/components/osler/admin/content-studio/file-explorer.tsx", 'node.items.length === 1 ? t("admin.studio.itemsOne")'],
  ["src/components/osler/admin/content-studio/content-studio.tsx", 'filteredItems.length === 1 ? t("admin.studio.statusBar.itemsOne")'],
]) {
  check(`${file} picks the singular at one`, read(file).includes(needle));
}

// ── Raw editor h1, single main, live aria-controls, search combobox ────
for (const [file, needle] of [
  ["src/app/admin/content/raw/page.tsx", '<h1 className="sr-only">{t("admin.content.raw.missingKeyTitle")}</h1>'],
  ["src/app/admin/content/raw/page.tsx", '<h1 className="sr-only" dir="ltr">'],
  ["src/components/osler/qbank/home-view.tsx", "aria-controls={active ? `qbank-panel-${tab.id}` : undefined}"],
  ["src/components/osler/combobox.tsx", "aria-controls={open ? listId : undefined}"],
  ["src/components/osler/global-search-panel.tsx", 'role="combobox"'],
  ["src/components/osler/global-search-panel.tsx", "aria-activedescendant={activeOptionId}"],
  ["src/components/osler/global-search-panel.tsx", 'role="listbox" id={listId}'],
  ["src/components/osler/global-search-panel.tsx", 'role="option"'],
  ["scripts/e2e/lib/world.mjs", "openCount: 0"],
  ["src/components/osler/admin/support-tickets-table.tsx", "setOpenCount(r.openCount ?? 0)"],
]) {
  check(`${file} keeps ${needle.slice(0, 48)}`, read(file).includes(needle));
}
// The bare admin faces render outside the admin shell's <main>, so each
// carries its own: the OAuth consent route and the access-denied dead end
// were the two admin surfaces with no main landmark at all (183-screen
// UX/QC round, ar/en, mobile/desktop).
for (const [file, needle] of [
  ["src/components/osler/admin/admin-shell.tsx", '<main className="min-h-dvh bg-background safe-pt safe-pb">{children}</main>'],
  ["src/components/osler/admin/admin-route-guard.tsx", '<main className="flex h-screen'],
]) {
  check(`${file} keeps its bare-face <main>`, read(file).includes(needle));
}
// The app shell owns the one <main>; views nested inside it must not add
// a second landmark.
for (const file of ["src/components/osler/library.tsx", "src/components/osler/qbank/quiz-view.tsx"]) {
  check(`${file} has no nested <main>`, !read(file).includes("<main"));
}
// The closed assistant launcher's window is not in the DOM, so it must
// not claim to control it; aria-controls appears only while open, and
// aria-expanded carries the state either way.
check("assistant launcher has no dangling aria-controls",
  read("src/components/osler/admin/admin-assistant-window.tsx").includes(
    'aria-controls={assistant.open ? "admin-assistant-window" : undefined}'));
check("assistant launcher reports aria-expanded",
  read("src/components/osler/admin/admin-assistant-window.tsx").includes("aria-expanded={assistant.open}"));

// ── No skipped heading level under the h1 ───────────────────────────────
// The 183-screen round found h1 -> h3 on 88 screens: the EmptyState title
// (the first heading on empty hubs and admin load-data gates), the Learn
// module cards, the Library sidebar, the tracker lanes and the export
// source/topic cards all sat a level too deep, and the folder browser's
// pack titles a level under that. Same classes, one level up.
for (const [file, needle] of [
  ["src/components/osler/ui-primitives/states.tsx", '<Motion.h2\n        className="osler-empty__title"'],
  ["src/components/osler/learn.tsx", '<h2 className="text-base md:text-lg font-semibold">'],
  ["src/components/osler/library.tsx", '<h2 className="text-xs font-semibold uppercase tracking-wider'],
  ["plugins/study-tracker/src/kanban-view.tsx", '<h2 className="flex items-center gap-2 px-1 pt-1'],
  ["src/components/osler/admin/export/source-picker.tsx", '<h2 className="text-sm font-semibold">'],
  ["src/components/osler/content-folder-browser.tsx", '<h3 className="break-words text-sm font-medium"'],
]) {
  check(`${file} keeps its heading level`, read(file).includes(needle));
}
check("folder browser pack titles are not h4",
  !read("src/components/osler/content-folder-browser.tsx").includes("<h4"));
// ChartCard titles default to h3 under a section heading (admin
// analytics); the flashcards hub card is a page section itself, so it
// asks for h2 instead of skipping from the h1.
check("flashcards ChartCard titles at h2",
  read("src/components/osler/flashcard-studio/index.tsx").includes('titleAs="h2"'));

if (failures) {
  console.log(`test:page-headings — ${failures} failure(s)`);
  process.exit(1);
}
console.log("test:page-headings — page h1s, singular counts, single main, live aria-controls and search combobox pinned");
