#!/usr/bin/env node
/**
 * The question-bank entry reads as a bank, and its screen never shows an
 * empty registry for a failed load - `npm run test:question-bank-entry`.
 *
 * Slice 1 has no question data, so the risks are the ones a first screen always
 * has: an entry that looks like a folder (and so invites a drop), a form that
 * offers a database the Worker cannot reach, and a failed load rendered as "no
 * banks yet" - which an admin would read as "nothing here" rather than "we
 * could not ask".
 */
import { readFileSync } from "node:fs";

const failures = [];
const check = (ok, msg) => { if (!ok) failures.push(msg); };
const read = (p) => readFileSync(p, "utf8");

const rail = read("src/components/osler/admin/content-studio/category-rail.tsx");
const studio = read("src/components/osler/admin/content-studio/content-studio.tsx");
const panel = read("src/components/osler/admin/question-banks-panel.tsx");
const api = read("src/components/osler/admin/admin-api.ts");

// ── the entry ──────────────────────────────────────────────────────────────
check(/onOpenBanks\?: \(\) => void;/.test(rail), "the rail needs its own bank entry prop");
check(/<Database className="size-3.5" \/>/.test(rail), "the bank entry must have its own icon, not a folder");
check(!/>D1</.test(rail), "the entry must not carry a D1 badge — students and admins read Question banks");
check(/aria-pressed=\{banksActive\}/.test(rail), "the entry must report whether it is open");
// A bank is not a folder: the entry takes no drop target and offers no folder actions.
const banksBlock = rail.slice(rail.indexOf("{onOpenBanks && ("), rail.indexOf("{hasShortcuts &&"));
check(banksBlock.length > 0, "the bank entry must render with the categories, above the shortcuts");
check(rail.indexOf("admin.studio.categories") < rail.indexOf("{onOpenBanks && ("), "categories heading must come before the bank entry");
check(!/dropTarget/.test(banksBlock) && !/onDropFiles/.test(banksBlock), "the bank entry must not be a drop target");
check(!/onUnpinFolder|FolderPlus|onOpenFolder/.test(banksBlock), "the bank entry must offer no folder actions");
check(/onOpenBanks=\{\(\) => setBanksOpen\(true\)\}/.test(studio), "the studio must open the bank surface from the rail");
check(/<QuestionBanksPanel \/>/.test(studio), "the studio must render the bank panel");

// ── the screen ─────────────────────────────────────────────────────────────
check(/kind: "failed"; message: string/.test(panel), "the panel must model a failed load");
check(/if \(state\.kind === "failed"\) \{/.test(panel), "the failure must have its own branch");
check(
  panel.indexOf('if (state.kind === "failed") {') < panel.indexOf("state.banks.length === 0"),
  "failure must be decided BEFORE the empty state",
);
check(/role="alert"/.test(panel), "the failure must be announced");
check(/admin\.banks\.loadFailedTitle/.test(panel) && /admin\.banks\.retry/.test(panel), "the failure must say what happened and offer a retry");

// ── the form can only offer bindings that exist ────────────────────────────
check(/availableBindings/.test(api), "the API client must expose the bindings the Worker reports");
check(/\{bindings\.map\(\(b\) => \(/.test(panel), "the binding picker must come from the API's list");
check(/admin\.banks\.bindingHint/.test(panel), "the form must say a new database has to be provisioned and bound first");
check(/questionBanks:/.test(api) && /createQuestionBank:/.test(api) && /updateQuestionBank:/.test(api), "the client must cover list, create and update");


// ── the student never sees the storage name ─────────────────────────────
const studentFiles = [
  "src/components/osler/qbank/content-tab.tsx",
  "src/components/osler/qbank/create-test-tab.tsx",
  "src/components/osler/qbank/d1-custom-builder.tsx",
  "src/lib/osler/i18n/en.ts",
  "src/lib/osler/i18n/ar.ts",
];
for (const file of studentFiles) {
  const text = read(file);
  // Visible text only: a D1 badge, a "· D1" suffix, or a dictionary string
  // naming it. Internal identifiers (listD1Banks, d1: keys) never render.
  const visible = file.includes("/i18n/")
    ? /"[^"]*\bD1\b[^"]*"/.test(text)
    : />\s*D1\s*</.test(text) || /· D1/.test(text);
  check(!visible, `${file} must not show the word D1 to students`);
}
const contentTab = read("src/components/osler/qbank/content-tab.tsx");
check(/data-slot="question-bank-card"/.test(contentTab), "the Content tab must render question-bank cards");
check(/onOpenQuestionBank\(bank\.id\)/.test(contentTab), "a bank card must hand its bank id up");
const homeView = read("src/components/osler/qbank/home-view.tsx");
check(/onOpenQuestionBank=/.test(homeView) && /onHomeTabChange\("create"\)/.test(homeView),
  "tapping a bank card must go straight to the Custom tab");
check(/initialBankId=\{pendingBankId\}/.test(homeView), "the tapped bank must be preselected in Custom");
const builder = read("src/components/osler/qbank/d1-custom-builder.tsx");
check(/initialBankId/.test(builder) && /toggleBank\(bank\)/.test(builder),
  "the Custom builder must tick the bank the student arrived from");
const workerBanks = read("cloudflare/worker/src/question-banks.ts");
check(!/No D1 binding/.test(workerBanks), "student-reachable bank errors must not name the storage");

// ── both dictionaries ──────────────────────────────────────────────────────
const DICTS = ["src/lib/osler/i18n/en-admin.ts", "src/lib/osler/i18n/ar-admin.ts"].map(read);
for (const key of [
  "admin.banks.title",
  "admin.banks.subtitle",
  "admin.banks.new",
  "admin.banks.fieldSlug",
  "admin.banks.fieldTable",
  "admin.banks.fieldBinding",
  "admin.banks.bindingHint",
  "admin.banks.emptyTitle",
  "admin.banks.emptyBody",
  "admin.banks.loadFailedTitle",
  "admin.banks.retry",
  "admin.banks.status.open",
  "admin.banks.railHint",
  "admin.banks.cancel",
]) {
  check(DICTS.some((d) => d.includes(`"${key}"`)), `no admin dictionary carries ${key}`);
}

if (failures.length) {
  console.error(`FAIL - ${failures.length} question-bank entry problem(s):`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log("OK  - the bank entry is distinct from a folder, students never see the storage name, and its screen decides about failure first");
