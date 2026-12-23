#!/usr/bin/env node
/**
 * Contextual quick actions for the admin assistant -
 * `npm run test:admin-assistant-chips`.
 *
 * The chips follow the page under the assistant window, so the mapping is
 * the thing that can be wrong: a nav page with no chip set silently falls
 * back to the generic three, a renamed section orphans its chips, and a
 * label or prompt key missing from one dictionary renders as the raw key.
 * This pins all three without a DOM, the way test-admin-nav pins the gate.
 */
const CLAIM =
  "runs: the bundled chip mapping and nav modules, asserting every context has a chip set and every label and prompt key exists in both dictionaries";
void CLAIM;
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const esbuild = (await import("esbuild")).default ?? (await import("esbuild"));
fs.mkdirSync("out", { recursive: true });
let chipsMod = null;
let navMod = null;
try {
  await esbuild.build({
    entryPoints: [
      "src/components/osler/admin/admin-assistant-chips.ts",
      "src/components/osler/admin/admin-nav.ts",
    ],
    bundle: true,
    format: "cjs",
    platform: "node",
    outdir: "out/.admin-assistant-chips",
    logLevel: "silent",
  });
  chipsMod = require(path.resolve("out/.admin-assistant-chips/admin-assistant-chips.js"));
  navMod = require(path.resolve("out/.admin-assistant-chips/admin-nav.js"));
} catch (e) {
  console.log("  FAIL chips/nav module missing or unbuildable:", String(e.message).split("\n")[0]);
}
if (!chipsMod || !navMod) process.exit(1);

const { assistantChipsForPathname, ASSISTANT_CHIP_SECTIONS } = chipsMod;
const { ADMIN_NAV } = navMod;
let failures = 0;
const check = (name, ok, detail) => {
  if (!ok) { failures++; console.log(`  FAIL ${name}${detail ? `: ${detail}` : ""}`); }
};

// ── Every nav page has its own chips, and no chip set is orphaned ──────────
const navSections = ADMIN_NAV.map((item) => item.href.split("/").filter(Boolean)[1]);
for (const section of navSections) {
  const set = assistantChipsForPathname(`/admin/${section}`);
  check(`/admin/${section} gets its own chips`, set.context === section, set.context);
  check(`/admin/${section} offers 3 chips`, set.chips.length === 3, String(set.chips.length));
}
for (const section of ASSISTANT_CHIP_SECTIONS) {
  check(`chip section ${section} is a real nav page`, navSections.includes(section));
}

// ── The examples the feature was asked for ─────────────────────────────────
check(
  "content offers to review the drafts",
  assistantChipsForPathname("/admin/content").chips[0].labelKey === "admin.assistant.chip.content.drafts",
);
check(
  "tickets offers to summarize the open ones",
  assistantChipsForPathname("/admin/tickets").chips[0].labelKey === "admin.assistant.chip.tickets.open",
);

// ── Sub-routes inherit, unknown routes fall back ───────────────────────────
check("sub-route inherits its section", assistantChipsForPathname("/admin/content/raw").context === "content");
check("trailing slash still resolves", assistantChipsForPathname("/admin/tickets/").context === "tickets");
for (const pathname of ["/admin", "/admin/", "/admin/mcp-authorize", "/admin/no-such-page", "/", "", null, undefined, "/content", "/student/tickets", "/adminx/content"]) {
  const set = assistantChipsForPathname(pathname);
  check(`${String(pathname)} falls back to generic`, set.context === "generic" && set.chips.length === 3, set.context);
}
check(
  "generic keeps the original three prompts",
  assistantChipsForPathname("/admin").chips.map((c) => c.promptKey).join(",") ===
    "admin.assistant.chip.pending,admin.assistant.chip.stats,admin.assistant.chip.tickets",
);

// ── Every label and prompt exists in both dictionaries ─────────────────────
const dict = (file) => {
  const text = fs.readFileSync(file, "utf8");
  const entries = new Map();
  for (const match of text.matchAll(/"([^"]+)":\s*"((?:[^"\\]|\\.)*)"/g)) entries.set(match[1], match[2]);
  return entries;
};
const en = dict("src/lib/osler/i18n/en-admin.ts");
const ar = dict("src/lib/osler/i18n/ar-admin.ts");

const allSets = [
  assistantChipsForPathname("/admin"),
  ...ASSISTANT_CHIP_SECTIONS.map((section) => assistantChipsForPathname(`/admin/${section}`)),
];
const seenIds = new Set();
for (const set of allSets) {
  for (const chip of set.chips) {
    check(`chip id ${chip.id} is unique`, !seenIds.has(chip.id));
    seenIds.add(chip.id);
    for (const [name, table] of [["en", en], ["ar", ar]]) {
      const label = table.get(chip.labelKey);
      const prompt = table.get(chip.promptKey);
      check(`${chip.labelKey} exists in ${name}`, typeof label === "string" && label.length > 0);
      check(`${chip.promptKey} exists in ${name}`, typeof prompt === "string" && prompt.length > 0);
      if (label && prompt) {
        check(`${chip.id} label is shorter than its prompt in ${name}`, label.length < prompt.length);
      }
    }
  }
}

if (failures) {
  console.error(`admin-assistant-chips: ${failures} failed`);
  process.exit(1);
}
console.log(`admin-assistant-chips: ${seenIds.size} chips across ${allSets.length} contexts, labels and prompts in both dictionaries`);
