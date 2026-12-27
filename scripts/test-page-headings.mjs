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
  ["src/components/osler/settings/index.tsx", '<h1 className="sr-only">{t("settings.title")}</h1>', 1],
  ["src/app/admin/settings/page.tsx", '<h1 className="sr-only">{t("admin.settings.title")}</h1>', 1],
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

if (failures) {
  console.log(`test:page-headings — ${failures} failure(s)`);
  process.exit(1);
}
console.log("test:page-headings — page h1s and singular item counts pinned");
