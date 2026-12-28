#!/usr/bin/env node
/**
 * Every settings section is reachable by URL - `npm run test:settings-sections`.
 *
 * `/settings?section=<id>` is a real deep link: the settings hub reads it on
 * mount and switches to that pane. The route kept its own hand-written copy of
 * the valid ids, and the copy had drifted: `sessions` and `flashcards`
 * existed as sections, rendered from the catalog, and were listed in the hub
 * - but the route did not recognise them, so a link or a reload on one of
 * those panes redirected the user to Account.
 *
 * The ids now come from the catalog itself. These checks keep it that way: the
 * catalog, the `SettingsSection` union and the route must describe one set.
 * `aiKeys` and `agents` are no longer sections - they are tabs inside the
 * one AI section - but their deep links must keep resolving to that section
 * with the matching tab open, so the alias table is checked too.
 */
import { readFileSync } from "node:fs";

const failures = [];
const read = (p) => readFileSync(p, "utf8");
const check = (ok, label) => {
  if (!ok) failures.push(label);
};

const hub = read("src/components/osler/settings/index.tsx");
const page = read("src/app/(app)/settings/page.tsx");

// --- the route must not keep its own list ---------------------------------
check(!/VALID_SECTIONS/.test(page), "the settings route must not keep its own section allowlist");
check(/resolveSettingsSection/.test(page), "the settings route must validate sections against the catalog");
check(
  /import \{[^}]*resolveSettingsSection[^}]*\} from "@\/components\/osler\/settings"/.test(page),
  "the settings route must import resolveSettingsSection from the settings hub",
);

// --- the catalog is the source of truth -----------------------------------
check(/SETTINGS_SECTION_IDS[^=]*=\s*SECTIONS\.map/.test(hub), "SETTINGS_SECTION_IDS must be derived from SECTIONS");
check(/export function isSettingsSection\(/.test(hub), "the hub must export isSettingsSection");
check(/export function resolveSettingsSection\(/.test(hub), "the hub must export resolveSettingsSection");


// --- the union and the catalog must list the same ids ---------------------
const unionMatch = hub.match(/export type SettingsSection\s*=([^;]+);/);
check(Boolean(unionMatch), "SettingsSection union not found");
const unionIds = unionMatch
  ? [...unionMatch[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]).sort()
  : [];

const catalogBlock = hub.slice(hub.indexOf("const SECTIONS: SectionMeta[] = ["), hub.indexOf("export const SETTINGS_SECTION_IDS"));
const catalogIds = [...catalogBlock.matchAll(/\{\s*id:\s*"([^"]+)"/g)].map((m) => m[1]).sort();
check(catalogIds.length > 0, "the SECTIONS catalog looks empty");

check(
  unionIds.join(",") === catalogIds.join(","),
  `SettingsSection and SECTIONS disagree: union-only [${unionIds.filter((id) => !catalogIds.includes(id)).join(", ")}], catalog-only [${catalogIds.filter((id) => !unionIds.includes(id)).join(", ")}]`,
);

// --- the retired AI section ids resolve to AI tabs, not to Account -------
for (const [alias, tab] of [["aiKeys", "providers"], ["agents", "agents"]]) {
  check(
    new RegExp(`${alias}: \\{ section: "ai", aiTab: "${tab}" \\}`).test(hub),
    `?section=${alias} must resolve to the AI section's ${tab} tab`,
  );
  check(!catalogIds.includes(alias), `"${alias}" is a tab now, not a rail section`);
}

// --- every section must have a pane ---------------------------------------
const renderBlock = hub.slice(hub.indexOf("function renderSection("), hub.indexOf("function renderSection(") + 4000);
const renderedIds = new Set([...renderBlock.matchAll(/case\s+"([^"]+)":/g)].map((m) => m[1]));
for (const id of catalogIds) {
  check(renderedIds.has(id), `renderSection has no case for "${id}"`);
}

// --- the admin AI section is one section with tabs, like the student's ---
const adminPage = read("src/app/admin/settings/page.tsx");
for (const [alias, tab] of [["aiProviders", "instance"], ["apiTokens", "agents"]]) {
  check(
    new RegExp(`${alias}: "${tab}"`).test(adminPage),
    `admin ?section=${alias} must resolve to the AI section's ${tab} tab`,
  );
  check(
    !new RegExp(`\{ id: "${alias}"`).test(adminPage),
    `admin "${alias}" is a tab now, not a rail section`,
  );
}
check(/AdminAiHubSection/.test(adminPage), "admin settings must render the consolidated AI hub");

if (failures.length) {
  console.error(`FAIL - ${failures.length} settings-section problem(s):`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`OK  - ${catalogIds.length} settings sections, all reachable by URL and all rendered`);
