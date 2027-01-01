#!/usr/bin/env node
/**
 * A failed load must not render as an empty list - `npm run test:load-error-states`.
 *
 * Both panels used to fold a request failure into their empty state:
 *   - support: `listMyTickets().then(setTickets).catch(() => setTickets([]))`,
 *     so a network or auth failure told the user "No reports yet" and hid the
 *     conversations they already had;
 *   - sessions: `catch { setSessions([]) }`, so the security panel that lists
 *     signed-in devices claimed the account had none when the request failed.
 * Both now keep the failure separate and offer a retry.
 *
 * Source-level: the repo has no DOM harness, and the invariant is control flow
 * a reviewer can read.
 */
import { readFileSync, readdirSync } from "node:fs";


/** Every .tsx under the admin components, sorted. */
function listAdminTsx(dir = "src/components/osler/admin") {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) out.push(...listAdminTsx(path));
    else if (entry.name.endsWith(".tsx")) out.push(path);
  }
  return out.sort();
}

const failures = [];
const read = (p) => readFileSync(p, "utf8");
const check = (ok, label) => {
  if (!ok) failures.push(label);
};

// --- support -------------------------------------------------------------
const support = read("src/components/osler/settings/support-section.tsx");
check(!/\.catch\(\(\) => setTickets\(\[\]\)\)/.test(support), "support must not turn a load failure into an empty ticket list");
check(/setLoadFailed\(true\)/.test(support), "support must record the failure");
check(/support\.section\.loadFailedTitle/.test(support), "support must render a load-failure title");
check(/support\.section\.loadFailedDesc/.test(support), "support must explain the failure");
check(/t\("common\.retry"\)/.test(support), "support must offer a retry");

// --- sessions ------------------------------------------------------------
const sessions = read("src/components/osler/settings/sessions-section.tsx");
check(/setLoadFailed\(true\)/.test(sessions), "sessions must record the failure");
check(/settings\.sessions\.loadFailed/.test(sessions), "sessions must say the list could not load");
check(/t\("common\.retry"\)/.test(sessions), "sessions must offer a retry");
check(
  sessions.indexOf("loadFailed ?") < sessions.indexOf('t("settings.sessions.empty")'),
  "the error branch must be checked before the empty state",
);

// A failed revoke is the same lie one step further on: the spinner stopped and
// nothing changed, so "sign out all other devices" that never reached the
// server left the user believing the other devices were gone.
check(!/catch \(err\) \{\s*console\.error\([^)]*\);\s*\}\s*finally/.test(sessions), "sessions must not swallow a failed revoke");
check(/catch \(err\)[\s\S]{0,400}settings\.sessions\.revokeFailed/.test(sessions), "a failed device revoke must tell the user");
check(
  /catch \(err\)[\s\S]{0,400}settings\.sessions\.signOutOthersFailed/.test(sessions),
  "a failed 'sign out all other devices' must tell the user",
);
check(/describeDevice\(info\.userAgent, t\)/.test(sessions), "the device label's prose fallbacks must come from the dictionaries");
for (const dict of ["src/lib/osler/i18n/en.ts", "src/lib/osler/i18n/ar.ts"]) {
  const text = read(dict);
  for (const key of [
    "settings.sessions.unknownDevice",
    "settings.sessions.browser",
    "settings.sessions.revokeFailed",
    "settings.sessions.signOutOthersFailed",
  ]) {
    check(text.includes(`"${key}"`), `${dict} is missing ${key}`);
  }
}

// --- admin access --------------------------------------------------------
// The load's catch was empty, so the panel's own error branch could never be
// reached and a failed fetch read as "No invites yet / No one is waiting".
const access = read("src/components/osler/admin/access-panel.tsx");
check(!/\}\s*catch\s*\(\s*\w*\s*\)\s*\{\s*\}\s*finally/.test(access), "admin access must not swallow a failed load");
check(/setError\(errText\(e\)\)/.test(access), "admin access must record the failure");
check(
  access.indexOf("if (error)") < access.indexOf('t("admin.access.invites.empty")'),
  "admin access must check the error before the empty states",
);

// --- admin pipeline ------------------------------------------------------
// A failed batch load rendered "No batches yet", which claims the instance has
// never published anything.
const pipeline = read("src/components/osler/admin/pipeline-panel.tsx");
check(/setBatchesFailed\(true\)/.test(pipeline), "pipeline must record a failed batch load");
check(/admin\.pipeline\.batches\.loadFailed/.test(pipeline), "pipeline must render a load-failure state");
check(
  pipeline.indexOf("batchesFailed ?") < pipeline.indexOf('t("admin.pipeline.batches.empty")'),
  "pipeline must check the failure before the empty state",
);

// --- settings account ----------------------------------------------------
// A session that the Worker could not confirm must not read as "signed out".
const account = read("src/components/osler/settings/account-section.tsx");
check(/setAccountUnconfirmed\(true\)/.test(account), "account must record an unconfirmed session");
check(/settings\.account\.unconfirmed/.test(account), "account must say it could not confirm the account");

// --- dictionaries --------------------------------------------------------
for (const dict of ["src/lib/osler/i18n/en.ts", "src/lib/osler/i18n/ar.ts"]) {
  const text = read(dict);
  for (const key of [
    "support.section.loadFailedTitle",
    "support.section.loadFailedDesc",
    "settings.sessions.loadFailed",
  ]) {
    check(text.includes(`"${key}"`), `${dict} is missing ${key}`);
  }
}

for (const [dict, keys] of [
  ["src/lib/osler/i18n/en-admin.ts", ["admin.pipeline.batches.loadFailed", "admin.pipeline.batches.loadFailedHint"]],
  ["src/lib/osler/i18n/ar-admin.ts", ["admin.pipeline.batches.loadFailed", "admin.pipeline.batches.loadFailedHint"]],
  ["src/lib/osler/i18n/en.ts", ["settings.account.unconfirmed"]],
  ["src/lib/osler/i18n/ar.ts", ["settings.account.unconfirmed"]],
]) {
  const text = read(dict);
  for (const key of keys) check(text.includes(`"${key}"`), `${dict} is missing ${key}`);
}


// --- the admin screens that set a failure flag and never read it ----------
// Found as one class, not one accident: each of these told an admin "nothing
// here" (or kept a spinner up) when the request had actually failed.
for (const [file, emptyKey, retry] of [
  ["src/components/osler/admin/review-queue.tsx", 't("admin.review.empty")', "onRetry={load}"],
  ["src/components/osler/admin/exams-admin/exams-admin.tsx", 't("admin.exams.emptyTitle")', "onRetry={load}"],
  ["src/components/osler/admin/exams-admin/grading.tsx", 't("admin.exams.gradingEmptyTitle")', "onRetry={load}"],
  ["src/components/osler/admin/exams-admin/scores-panel.tsx", 't("admin.exams.noAttemptsTitle")', "onRetry={load}"],
]) {
  const text = read(file);
  const failAt = text.indexOf("<LoadFailedState");
  const emptyAt = text.indexOf(emptyKey);
  check(failAt !== -1, `${file} must render LoadFailedState when the load failed`);
  check(emptyAt !== -1, `${file} keeps its empty state`);
  check(failAt < emptyAt, `${file}: the failure branch must come before the empty state`);
  check(text.includes(retry), `${file}: the retry must re-run the loader`);
}

// The analytics dashboard tracks failures per section and used to hand every
// panel `data: null, loading: false`, which each panel rendered as "no data".
const dashboard = read("src/components/osler/admin/analytics/analytics-dashboard.tsx");
check(/failed\.has\(id\)/.test(dashboard), "analytics must gate a failed section");
check(/loadSections\(\[id\], range\)/.test(dashboard), "the analytics retry must reload that section");
check(
  (dashboard.match(/\{gate\("/g) ?? []).length >= 10,
  "every analytics panel must go through the gate",
);


// --- notes autosave: a green "Saved" over a rejected write ----------------
// The same lie as an empty list over a failed load, and worse in one way: the
// person stops worrying about their work. The success affordance must be
// unreachable while the write is rejected, and the retry must re-run the write.
const noteDraft = read("src/components/osler/notes/shared.tsx");
check(/setSaveFailed\(true\)/.test(noteDraft), "note autosave must record a rejected write");
check(
  /catch \{\s*setSaveFailed\(true\);\s*\} finally \{\s*setSaving\(false\);/.test(noteDraft),
  "note autosave must clear the spinner on the failure path too",
);
check(
  /const flushSave[\s\S]{0,900}await notesStore\.save\(note\);[\s\S]{0,200}catch \{\s*setSaveFailed\(true\);\s*return false;/.test(noteDraft),
  "flushSave must not drop a rejected write",
);
check(
  /retrySave[\s\S]{0,400}notesStore\.save\(note\)/.test(noteDraft),
  "the retry must re-run the write, not the load",
);
const notePanel = read("src/components/osler/notes-panel.tsx");
check(
  notePanel.indexOf("saveFailed ?") !== -1 && notePanel.indexOf("saveFailed ?") < notePanel.indexOf('t("qbank.notes.editor.saved")'),
  "the not-saved state must come before the saved state",
);
for (const dict of ["src/lib/osler/i18n/en.ts", "src/lib/osler/i18n/ar.ts"]) {
  check(read(dict).includes('"qbank.notes.editor.saveFailed"'), `${dict} is missing qbank.notes.editor.saveFailed`);
}


// --- student AI keys: a failed request is not an empty account ------------
// `aiApi.keys().catch(() => ({ providers: [] }))` and `aiApi.usage().catch(()
// => null)` made a dropped request render as "0 tokens, 0 calls, no key
// attached" - the same false all-clear as an empty list over a failed load.
const aiKeys = read("src/components/osler/settings/ai-provider-section.tsx");
check(!/aiApi\.keys\(\)\.catch\(\(\) =>/.test(aiKeys), "AI keys must not fold a failed keys call into an empty result");
check(!/aiApi\.usage\(\)\.catch\(\(\) => null\)/.test(aiKeys), "AI keys must not fold a failed usage call into null");
check(/setKeysFailed\(/.test(aiKeys), "AI keys must record a failed keys call");
check(/setUsageFailed\(/.test(aiKeys), "AI keys must record a failed usage call");
check(
  aiKeys.indexOf("usageFailed ?") !== -1 && aiKeys.indexOf("usageFailed ?") < aiKeys.indexOf('t("settings.aiKeys.tokensToday")'),
  "the usage failure must be checked before the usage numbers",
);
check(
  aiKeys.indexOf("keysFailed ?") !== -1 && aiKeys.indexOf("keysFailed ?") < aiKeys.indexOf('t("settings.aiKeys.none")'),
  "the keys failure must be checked before the no-key state",
);
for (const dict of ["src/lib/osler/i18n/en.ts", "src/lib/osler/i18n/ar.ts"]) {
  const text = read(dict);
  for (const key of ["settings.aiKeys.keysLoadFailed", "settings.aiKeys.usageLoadFailed"]) {
    check(text.includes(`"${key}"`), `${dict} is missing ${key}`);
  }
}

// The instance section of the same file had the same shape: a failed usage
// read rendered the usage chart as "no usage in 14 days", and a failed keys
// read rendered "No instance key yet".
check(!/aiApi\.instanceKeys\(\)\.catch\(\(\) =>/.test(aiKeys), "the instance panel must not fold a failed keys call into an empty list");
check(!/aiApi\.usageDaily\(14\)\.catch\(\(\) => null\)/.test(aiKeys), "the instance panel must not fold a failed usage call into an empty chart");
check(/setInstanceKeysFailed\(/.test(aiKeys), "the instance panel must record a failed keys call");
check(
  aiKeys.indexOf("usageFailed ?") !== -1 && aiKeys.indexOf("usageFailed ?") < aiKeys.indexOf("<AiUsageChart"),
  "the usage failure must be checked before the usage chart",
);
check(
  aiKeys.indexOf("instanceKeysFailed ?") !== -1 && aiKeys.indexOf("instanceKeysFailed ?") < aiKeys.indexOf('t("admin.ai.key.none")'),
  "the keys failure must be checked before the no-key state",
);
for (const dict of ["src/lib/osler/i18n/en-admin.ts", "src/lib/osler/i18n/ar-admin.ts"]) {
  const text = read(dict);
  for (const key of ["admin.ai.key.loadFailed", "admin.ai.usage.loadFailed"]) {
    check(text.includes(`"${key}"`), `${dict} is missing ${key}`);
  }
}


// --- instance panel: a failed read is not "no version" / "no copy" --------
const instance = read("src/components/osler/settings/instance-section.tsx");
check(!/instanceApi\.version\(\)\.catch\(\(\) => null\)/.test(instance), "the instance panel must not fold a failed version read into null");
check(!/instanceApi\.contentBackup\(\)\.catch\(\(\) => null\)/.test(instance), "the instance panel must not fold a failed backup read into null");
check(/setVersionFailed\(/.test(instance) && /setBackupFailed\(/.test(instance), "the instance panel must record both failures");
check(
  instance.indexOf("versionFailed ?") !== -1 && instance.indexOf("versionFailed ?") < instance.indexOf('t("admin.instance.version.none")'),
  "the version failure must be checked before the no-version state",
);
check(
  instance.indexOf("backupFailed ?") !== -1 && instance.indexOf("backupFailed ?") < instance.indexOf('t("admin.instance.backup.noRuns")'),
  "the backup failure must be checked before the no-copy state",
);
for (const dict of ["src/lib/osler/i18n/en-admin.ts", "src/lib/osler/i18n/ar-admin.ts"]) {
  const text = read(dict);
  for (const key of ["admin.instance.version.loadFailed", "admin.instance.backup.loadFailed"]) {
    check(text.includes(`"${key}"`), `${dict} is missing ${key}`);
  }
}


// --- the learn hub: a failed PDF shelf is not "no PDFs" -------------------
// `.catch(() => [] as ContentTreeNode[])` made a failed shelf sum to 0, so the
// card claimed the instance had no PDFs. The hub already renders null as "—",
// so the failure keeps null.
const learn = read("src/components/osler/learn.tsx");
check(!/loadCategoryTreeByFolder\("pdf"\)\.catch\(\(\) => \[\]/.test(learn), "a failed PDF shelf must not be folded into an empty tree");
check(
  /entry\.status === "fulfilled" \? entry\.value : null/.test(learn),
  "a category that failed must stay unknown rather than summing to 0",
);
check(/pdfs: pdfTree && libraryTree \?/.test(learn), "the PDF count must only be summed from a tree that loaded");


// --- the exam hub: a failed pull is not "No exams yet" --------------------
const examsView = read("src/components/osler/exams/exams-view.tsx");
check(/setLoadFailed\(!gotData\)/.test(examsView), "the exam hub must record a pull that returned nothing");
check(
  examsView.indexOf("loadFailed ?") !== -1 && examsView.indexOf("loadFailed ?") < examsView.indexOf('t("exam.hub.emptyTitle")'),
  "the exam failure must be checked before the empty state",
);
for (const dict of ["src/lib/osler/i18n/en.ts", "src/lib/osler/i18n/ar.ts"]) {
  const text = read(dict);
  for (const key of ["exam.hub.loadFailedTitle", "exam.hub.loadFailedBody"]) {
    check(text.includes(`"${key}"`), `${dict} is missing ${key}`);
  }
}


// --- card drafts: a green "Draft saved" over a refused write --------------
// Same ruling as the notes autosave: the store's write is best-effort, but the
// toast must not claim a save the store refused.
const cardDrafts = read("src/lib/osler/cards/drafts.ts");
check(/export function saveCardDraft\(draft: CardDraft\): boolean/.test(cardDrafts), "saveCardDraft must report whether the write landed");
check(/return writeAll\(\[draft, \.\.\.others\]/.test(cardDrafts), "saveCardDraft must return the write outcome, not discard it");
check(/function writeAll\(drafts: CardDraft\[\]\): boolean/.test(cardDrafts), "writeAll must report whether the write landed");
const cardStudio = read("src/components/osler/admin/cards/card-studio.tsx");
check(/const saved = saveCardDraft\(/.test(cardStudio), "the studio must look at the save outcome");
check(/admin\.cards\.drafts\.saveFailed/.test(cardStudio), "the studio must say when a draft could not be saved");
for (const dict of ["src/lib/osler/i18n/en-admin.ts", "src/lib/osler/i18n/ar-admin.ts"]) {
  check(read(dict).includes('"admin.cards.drafts.saveFailed"'), `${dict} is missing admin.cards.drafts.saveFailed`);
}


// --- keyboard shortcuts: the green "Saved" needs a write that landed ------
check(/export function saveBindings\(bindings: Record<string, string>\): boolean/.test(read("src/lib/osler/shortcuts.ts")), "saveBindings must report whether the write landed");
const shortcutsSection = read("src/components/osler/settings/shortcuts-section.tsx");
check(/const wrote = saveBindings\(draft\)/.test(shortcutsSection), "the shortcuts section must look at the save outcome");
check(/settings\.shortcuts\.saveFailed/.test(shortcutsSection), "the shortcuts section must say when the write was refused");
for (const dict of ["src/lib/osler/i18n/en.ts", "src/lib/osler/i18n/ar.ts"]) {
  check(read(dict).includes('"settings.shortcuts.saveFailed"'), `${dict} is missing settings.shortcuts.saveFailed`);
}


// --- the assistant panel: a refused key write must not look configured ----
const aiAssistant = read("src/components/osler/ai-assistant.tsx");
check(/const persistPref = /.test(aiAssistant), "the assistant must guard its preference writes");
check(/if \(wrote\) setApiKey\(key\)/.test(aiAssistant), "the key state must follow a write that landed");
check(/ai\.error\.storageRefused/.test(aiAssistant), "the assistant must say when the store refused the write");
for (const dict of ["src/lib/osler/i18n/en.ts", "src/lib/osler/i18n/ar.ts"]) {
  check(read(dict).includes('"ai.error.storageRefused"'), `${dict} is missing ai.error.storageRefused`);
}


// --- the reader: a refused bookmark write must not flip the icon ----------
const articleModal = read("src/components/osler/article-modal.tsx");
check(/const next = new Set\(articleBookmarks\.live\(\)\)/.test(articleModal), "the bookmark state must be read back from the store, not taken from the toggle's return");
check(/library\.bookmarkSaveFailed/.test(articleModal), "the reader must say when the store refused the bookmark");
for (const dict of ["src/lib/osler/i18n/en.ts", "src/lib/osler/i18n/ar.ts"]) {
  check(read(dict).includes('"library.bookmarkSaveFailed"'), `${dict} is missing library.bookmarkSaveFailed`);
}


// --- preference toggles: a refused write must not look saved ---------------
// `try { setItem } catch {}` on its own splits a preference in two: the caller
// applies the value it was handed while every reader re-reads storage and gets
// the old one back. The switch then either snaps back (setting looks ignored)
// or stays put while the flag behind it disagrees, and either way the user is
// never told the choice will not survive a reload. Every stored preference now
// goes through lib/osler/prefs.ts, whose setter reports whether it persisted.
const prefs = read("src/lib/osler/prefs.ts");
check(/export function createBooleanPref/.test(prefs), "prefs.ts must own the boolean-preference writer");
check(/return !sessionOnly;/.test(prefs), "createBooleanPref.set must report whether the value persisted");
const PREF_MODULES = [
  "src/lib/osler/motion.ts",
  "src/lib/osler/performance.ts",
  "src/lib/osler/native/blur-effects.ts",
];
for (const file of PREF_MODULES) {
  const text = read(file);
  check(/createBooleanPref\(/.test(text), `${file} must store its preference through createBooleanPref`);
  check(!/localStorage\.(?:set|remove)Item/.test(text), `${file} must not write storage behind the preference's back`);
  check(/return persisted;/.test(text), `${file} must report whether the write persisted`);
}
const nativeSection = read("src/components/osler/settings/backup-native-section.tsx");
for (const setter of ["setAnimationsEnabled", "setBlurEffectsEnabled", "setLowPowerModeEnabled"]) {
  check(
    new RegExp(`SessionOnly\\(!${setter}\\(`).test(nativeSection),
    `the native section must keep the outcome of ${setter}`,
  );
}
check(/native\.pref\.sessionOnly/.test(nativeSection), "the native section must say when a preference was not saved");
for (const dict of ["src/lib/osler/i18n/en.ts", "src/lib/osler/i18n/ar.ts"]) {
  check(read(dict).includes('"native.pref.sessionOnly"'), `${dict} is missing native.pref.sessionOnly`);
}


// --- the AI settings form: no crash and no green "Saved" without a write ---
// The form's initial state is built from three unguarded `localStorage.getItem`
// calls and its save wrote four keys unguarded, so a storage-denied browser
// took the whole Settings page down and a refused save would still flip the
// button to "Saved". Reads and writes go through guarded helpers now, and the
// save reports its outcome.
const aiSection = read("src/components/osler/settings/ai-section.tsx");
check(/import \{ readLocal, writeLocal, removeLocal \} from "@\/lib\/osler\/local";/.test(aiSection), "the AI form must read and write storage through lib/osler/local");
check(/function saveAiForm\(state: AiFormState\): boolean/.test(aiSection), "saveAiForm must report whether the write landed");
check(/const wrote = saveAiForm\(draft\)/.test(aiSection), "saving the AI form must look at the write outcome");
check(/const wrote = saveAiForm\(next\)/.test(aiSection), "clearing the key must look at the write outcome");
check(/setJustSaved\(wrote\)/.test(aiSection), "the green Saved state must follow the write, not the click");
check(/settings\.ai\.saveRefused/.test(aiSection), "the form must say when the browser refused the write");
// A bare storage call in a state initializer or a click handler is what took
// Settings down; the section goes through lib/osler/local now.
const aiCodeLines = aiSection
  .split("\n")
  .filter((line) => !/^\s*(?:\*|\/\*|\/\/)/.test(line));
check(
  !aiCodeLines.some((line) => /localStorage\.(?:get|set|remove)Item/.test(line)),
  "the AI section must not touch localStorage directly",
);
check(/setSaveRefused\(wrote \? null : "save"\)/.test(aiSection), "a refused save must say so");
check(/setSaveRefused\(wrote \? null : "clear"\)/.test(aiSection), "a refused clear must say the key is still stored");
for (const dict of ["src/lib/osler/i18n/en.ts", "src/lib/osler/i18n/ar.ts"]) {
  check(read(dict).includes('"settings.ai.saveRefused"'), `${dict} is missing settings.ai.saveRefused`);
  check(read(dict).includes('"settings.ai.clearRefused"'), `${dict} is missing settings.ai.clearRefused`);
}


// --- the daily goal: a refused write must not show the new target ---------
// `dailyGoal.save()` set the in-memory cache and the React state before it
// awaited the write, so a rejected write left every screen showing a goal that
// storage did not hold until the next reload put it back.
const storageLib = read("src/lib/osler/storage.ts");
check(
  /await idbPut\("settings", DAILY_GOAL_SETTINGS_KEY, next\);\s*\n\s*cachedDailyGoal = next;/.test(storageLib),
  "dailyGoal.save must persist before it moves the cache",
);
const accountSection = read("src/components/osler/settings/account-section.tsx");
check(/catch \{\s*\n\s*setGoalTarget\(previous\);/.test(accountSection), "the goal presets must put the old target back when the write fails");
check(/dash\.goal\.saveFailed/.test(accountSection), "the goal settings must say when the write was refused");
const goalDialog = read("src/components/osler/daily-goal-dialog.tsx");
check(/setSaveFailed\(true\);\s*\n\s*return;/.test(goalDialog), "the goal dialog must not close as if the goal was set");
check(/dash\.goal\.saveFailed/.test(goalDialog), "the goal dialog must say when the write was refused");
for (const dict of ["src/lib/osler/i18n/en.ts", "src/lib/osler/i18n/ar.ts"]) {
  check(read(dict).includes('"dash.goal.saveFailed"'), `${dict} is missing dash.goal.saveFailed`);
}

// --- the daily goal range is one rule on every surface --------------------
// The dialog used to save `parseInt(custom) || 50` (empty became 50, 1000
// saved as 1000), onboarding saved every keystroke above zero, and the
// settings field was bound to the saved number so it could not be cleared.
// The range now lives at the storage boundary and each surface validates
// against the same constants instead of inventing its own.
check(/export const DAILY_GOAL_MIN = 5;/.test(storageLib), "storage must own the goal minimum");
check(/export const DAILY_GOAL_MAX = 500;/.test(storageLib), "storage must own the goal maximum");
check(/clampDailyGoalTarget\(patch\.target\)/.test(storageLib), "dailyGoal.save must clamp to the shared range");
check(!/parseInt\(customValue, 10\) \|\| 50/.test(goalDialog), "the goal dialog must not silently substitute 50 for an empty custom goal");
check(/dash\.goal\.invalidRange/.test(goalDialog), "the goal dialog must say the valid range");
check(/aria-pressed=\{active\}/.test(goalDialog), "goal presets must expose their pressed state");
const onboardingGoal = read("src/components/osler/onboarding/goal-step.tsx");
check(/num >= DAILY_GOAL_MIN && num <= DAILY_GOAL_MAX/.test(onboardingGoal), "onboarding must only save an in-range goal");
check(/goalDraft/.test(accountSection), "the settings goal field must edit a draft it can clear");
check(/commitGoalDraft/.test(accountSection), "the settings goal field must commit on blur/Enter");
for (const dict of ["src/lib/osler/i18n/en.ts", "src/lib/osler/i18n/ar.ts"]) {
  check(read(dict).includes('"dash.goal.invalidRange"'), `${dict} is missing dash.goal.invalidRange`);
}

// --- search browsing hands focus back to the input ------------------------
// The quick-filter chips refocused the search input; the browse tiles did
// not, so after tapping one, typing went nowhere and Enter re-tapped it.
const searchPanel = read("src/components/osler/global-search-panel.tsx");
check(
  /setKindFilter\(cat\.kind\);[\s\S]{0,400}inputRef\.current\?\.focus/.test(searchPanel),
  "search browse tiles must refocus the search input",
);

// --- session delete is two-step on both surfaces --------------------------
// The trash icon sits beside review/retake/export in a row of identical
// icon buttons; one stray tap deleted the session history with no undo,
// while Notes already required a second tap within 2.5s.
for (const [file, label] of [
  ["src/components/osler/qbank/tracker-tab.tsx", "tracker"],
  ["src/components/osler/session-history.tsx", "history"],
]) {
  const text = read(file);
  check(/confirmDelete/.test(text), `${label} session delete must arm before it deletes`);
  check(/2500/.test(text), `${label} session delete arm must expire`);
  check(!/onClick=\{\(\) => onDelete\(s\.id\)\}/.test(text), `${label} must not delete a session on the first tap`);
  check(!/onClick=\{onDelete\}/.test(text), `${label} must not delete a session on the first tap`);
}
for (const dict of ["src/lib/osler/i18n/en.ts", "src/lib/osler/i18n/ar.ts"]) {
  check(read(dict).includes('"qbank.tracker.confirmDeleteSession"'), `${dict} is missing qbank.tracker.confirmDeleteSession`);
}


// --- the settings saves: the cache follows the store, never leads it -------
// A cache moved before `await idbPut` means every synchronous reader sees a
// value the store refused, until the next reload drops it. One structural rule
// covers the whole file: no setCached or cached-settings assignment may sit on
// the line directly above an idbPut.
// A write whose rejection is swallowed inline (`await idbPut(...).catch(...)`)
// is deliberately fire-and-forget - video positions and tracker records are
// written every few seconds and nothing on screen claims they were saved - so
// those may move the cache first. A write whose failure the caller has to see
// may not.
const storageLines = storageLib.split("\n");
const cacheBeforeWrite = storageLines
  .map((line, i) => {
    if (!/^\s*(?:setCached\(|cached\w+\s*=)/.test(line)) return null;
    // The write may be a few lines below (a loop, or a batched call whose
    // argument list spans lines), so look ahead rather than at one line.
    for (let j = i + 1; j < Math.min(i + 4, storageLines.length); j += 1) {
      const ahead = storageLines[j];
      if (!/await idb(?:Put|PutBatch|Delete)\(/.test(ahead)) continue;
      if (/\.catch\(/.test(ahead)) return null;
      return `${i + 1}: ${line.trim()} then ${ahead.trim()}`;
    }
    return null;
  })
  .filter(Boolean);
check(cacheBeforeWrite.length === 0, `the cache must be moved after the write, not before: ${cacheBeforeWrite.join(" | ")}`);


// --- the annotation dock: a failed read must not read as "nothing marked" --
// The dock and the PDF marks list both folded a failed read into an empty
// list, which is the one message a student must never see about their own
// highlights unless it is true.
const annotationsDock = read("src/components/osler/annotations-dock.tsx");
check(
  !/\.catch\(\(\) => setItems\(\[\]\)\)/.test(annotationsDock),
  "the annotation dock must not fold a failed read into an empty list",
);
check((annotationsDock.match(/setLoadFailed\(true\)/g) ?? []).length >= 2, "both annotation lists must record the failure");
check(/annotations\.loadFailed/.test(annotationsDock), "both annotation lists must say the marks could not be loaded");
for (const dict of ["src/lib/osler/i18n/en.ts", "src/lib/osler/i18n/ar.ts"]) {
  check(read(dict).includes('"annotations.loadFailed"'), `${dict} is missing annotations.loadFailed`);
}


// --- downloads: a failed tree read must not read as "nothing downloaded" ---
const downloadsSection = read("src/components/osler/settings/downloads-section.tsx");
check(
  !/loadCategoryTrees\(\)\s*\n?\s*\.then\(setTrees\)\s*\n?\s*\.catch\(\(\) => setTrees\(\{\}\)\)/.test(downloadsSection),
  "the downloads manager must not fold a failed tree read into an empty map",
);
check(/setLoadFailed\(true\)/.test(downloadsSection), "the downloads manager must record the failure");
check(/settings\.downloads\.loadFailed/.test(downloadsSection), "the downloads manager must say the read failed");
for (const dict of ["src/lib/osler/i18n/en.ts", "src/lib/osler/i18n/ar.ts"]) {
  check(read(dict).includes('"settings.downloads.loadFailed"'), `${dict} is missing settings.downloads.loadFailed`);
}


// --- the dashboard: a failed content read must not read as "no packs" -----
const dashboardView = read("src/components/osler/dashboard.tsx");
check(
  !/\.catch\(\(\) => setLeaves\(\[\]\)\)/.test(dashboardView),
  "the dashboard must not fold a failed content read into an empty pack list",
);
check(/setLeavesFailed\(true\)/.test(dashboardView), "the dashboard must record a total content failure");
check(/dash\.contentLoadFailed/.test(dashboardView), "the dashboard must say the content could not be loaded");
for (const dict of ["src/lib/osler/i18n/en.ts", "src/lib/osler/i18n/ar.ts"]) {
  check(read(dict).includes('"dash.contentLoadFailed"'), `${dict} is missing dash.contentLoadFailed`);
}


// --- the admin user search: a failed query must not read as "no users" ----
const commandPalette = read("src/components/osler/admin/admin-command-palette.tsx");
check(
  !/\.catch\(\(\) => setUsers\(\[\]\)\)/.test(commandPalette),
  "the admin user search must not fold a failed query into an empty list",
);
check(/setUsersFailed\(true\)/.test(commandPalette), "the admin user search must record the failure");
check(/admin\.search\.usersFailed/.test(commandPalette), "the admin user search must say it could not run");
for (const dict of ["src/lib/osler/i18n/en-admin.ts", "src/lib/osler/i18n/ar-admin.ts"]) {
  check(read(dict).includes('"admin.search.usersFailed"'), `${dict} is missing admin.search.usersFailed`);
}


// --- the exam form: a failed pack read must not offer "create a pack" ------
const examForm = read("src/components/osler/admin/exams-admin/exam-form.tsx");
check(
  !/\.catch\(\(\) => setPacks\(\[\]\)\)/.test(examForm),
  "the exam form must not fold a failed pack read into an empty list",
);
check(/setPacksFailed\(true\)/.test(examForm), "the exam form must record the failure");
check(/admin\.exams\.packsFailed/.test(examForm), "the exam form must say the packs could not be loaded");
check(/!packsFailed && examPacks\.length === 0/.test(examForm), "the create-a-pack call to action must not render over a failed read");
for (const dict of ["src/lib/osler/i18n/en-admin.ts", "src/lib/osler/i18n/ar-admin.ts"]) {
  check(read(dict).includes('"admin.exams.packsFailed"'), `${dict} is missing admin.exams.packsFailed`);
}


// --- "to note": a failed note must not look like a successful tap ---------
check((annotationsDock.match(/setNoteFailed\(true\)/g) ?? []).length >= 2, "both annotation lists must record a failed note");
check(/annotations\.noteFailed/.test(annotationsDock), "both annotation lists must say the note could not be created");
for (const dict of ["src/lib/osler/i18n/en.ts", "src/lib/osler/i18n/ar.ts"]) {
  check(read(dict).includes('"annotations.noteFailed"'), `${dict} is missing annotations.noteFailed`);
}


// --- a shared video link that opens nothing must say so -------------------
const videosStudio = read("src/components/osler/videos-studio/index.tsx");
check(!/if \(found\) openVideo\(found\);\s*\n\s*\}\)\s*\n\s*\.catch\(\(\) => \{\}\)/.test(videosStudio), "the video deep link must not fail silently");
check(/videos\.linkNotFound/.test(videosStudio), "the video deep link must say the video could not be opened");
for (const dict of ["src/lib/osler/i18n/en.ts", "src/lib/osler/i18n/ar.ts"]) {
  check(read(dict).includes('"videos.linkNotFound"'), `${dict} is missing videos.linkNotFound`);
}


// --- copying a one-time token: the tick must follow the clipboard ---------
// The token is shown once. A copy that the browser refused but that still
// painted a tick sends the admin off to paste nothing, with no way to get the
// token back except revoking it and minting another.
const apiTokens = read("src/components/osler/settings/api-tokens-section.tsx");
check(
  !/navigator\.clipboard\.writeText\(value\)\.catch\(\(\) => \{\}\)/.test(apiTokens),
  "the token copy must not swallow a refused clipboard write",
);
check(/setCopyFailed\(tag\)/.test(apiTokens), "the token copy must record a refused clipboard write");
check(/admin\.tokens\.copyFailed/.test(apiTokens), "the token copy must say the copy was refused");
for (const dict of ["src/lib/osler/i18n/en.ts", "src/lib/osler/i18n/ar.ts"]) {
  check(read(dict).includes('"admin.tokens.copyFailed"'), `${dict} is missing admin.tokens.copyFailed`);
}


// --- danger zone: "cleared" may only be said after the writes landed -------
// clearAll tombstones every answered question; those writes are the clear. It
// used to fire them with .catch(console.warn) from a sync method, so the
// button toasted "cleared" while the writes were still in flight (and stayed
// silent when they were refused, putting the progress back on reload).
{
  const storage = read("src/lib/osler/storage.ts");
  const start = storage.indexOf("async clearAll(");
  check(start !== -1, "storage.clearAll must be async so its caller can await the tombstones");
  const body = start === -1 ? "" : storage.slice(start, storage.indexOf("dispatchChange(", start) + 400);
  check(
    !/idbPut\([^)]*\)\s*\.catch\(/.test(body),
    "storage.clearAll must not swallow a refused tombstone write",
  );
  check(
    /await (?:Promise\.all\(writes\)|persistTombstones\(writes\))/.test(body),
    "storage.clearAll must await every tombstone write",
  );

  // The class, not the one method: any awaited clear* that writes tombstones
  // must surface a refusal instead of swallowing it. A previous `clearPack`
  // was async but still fired .catch(console.warn), so a caller that awaited
  // it would believe a clear had landed.
  for (const match of storage.matchAll(/\n  (async clear\w+)\(/g)) {
    const at = match.index ?? 0;
    const clearBody = storage.slice(at, storage.indexOf("\n  }", at));
    check(
      !/\.catch\(console\.warn\)/.test(clearBody),
      `${match[1]} is async but swallows a refused tombstone write`,
    );
  }

  const danger = read("src/components/osler/settings/danger-section.tsx");
  const awaitAt = danger.indexOf("await storage.clearAll();");
  check(awaitAt !== -1, "the danger zone must await storage.clearAll()");
  const toastAt = danger.indexOf('t("settings.danger.clearedAll")');
  check(toastAt !== -1, "the danger zone must still report the clear");
  check(
    awaitAt !== -1 && toastAt !== -1 && toastAt > awaitAt,
    "the danger zone must not report cleared before the clear resolved",
  );
}


// --- guide replay: do not navigate unless the flag was actually cleared ----
// "Replay" removes the completed flag and sends the user to the view, which
// auto-opens the tour on mount. A refused localStorage write used to be
// swallowed, so the button navigated to a view that silently did nothing.
{
  const wt = read("src/components/osler/walkthrough/spotlight-walkthrough.tsx");
  check(
    /export function clearWalkthroughCompleted\(tour: TourId\): boolean/.test(wt),
    "clearWalkthroughCompleted must report whether the flag was removed",
  );
  const danger = read("src/components/osler/settings/danger-section.tsx");
  const replay = danger.indexOf("clearWalkthroughCompleted(g.tour)");
  check(replay !== -1, "the guides section must still clear the completed flag");
  check(
    /if \(!clearWalkthroughCompleted\(g\.tour\)\)/.test(danger),
    "guide replay must check the result before navigating",
  );
  check(
    danger.indexOf("settings.guides.replayFailed") !== -1,
    "guide replay must tell the user when the flag could not be cleared",
  );
}


// --- deck reset: "reset" is only true once the tombstones landed ----------
{
  const studio = read("src/components/osler/flashcard-studio/index.tsx");
  check(
    /async function resetDeckProgress\(\)/.test(studio),
    "resetDeckProgress must be async so it can await the deck tombstones",
  );
  const resetAt = studio.indexOf("async function resetDeckProgress()");
  const resetBody = resetAt === -1 ? "" : studio.slice(resetAt, studio.indexOf('toast({ title: t("flash.deck.reset") })', resetAt));
  check(
    /await Promise\.all\(writes\)/.test(resetBody),
    "resetDeckProgress must await the deck tombstones before it reports the reset",
  );
  check(
    /flash\.deck\.resetFailed/.test(resetBody),
    "resetDeckProgress must say so when the reset could not be saved",
  );
}


// --- the class, generically ----------------------------------------------
// Every admin file that renders an empty state must have decided about failure
// before it: either a failure branch of its own, or a parent that gates it. The
// four exceptions below are the shared primitives themselves and two purely
// presentational screens.
const EMPTY_STATE_ALLOWED = new Set([
  "src/components/osler/admin/load-failed-state.tsx",
  "src/components/osler/admin/admin-table.tsx",
  "src/components/osler/admin/analytics/analytics-cloudflare-limits.tsx",
  "src/components/osler/admin/exams-admin/folders.tsx",
]);
const FAILURE_BRANCH = /(if\s*\([^)]*(?:[Ff]ailed|[Ee]rror)[^)]*\)|(?:[Ff]ailed|[Ee]rror)\s*(?:\?|\|\||&&))/;
for (const file of [...listAdminTsx(), ...listAdminTsx("src/components/osler/settings")]) {
  const text = read(file);
  const first = text.indexOf("<EmptyState");
  if (first === -1) continue;
  if (EMPTY_STATE_ALLOWED.has(file)) continue;
  check(
    FAILURE_BRANCH.test(text.slice(0, first)),
    `${file} renders an empty state without deciding about failure first`,
  );
}

// --- student surfaces ----------------------------------------------------
// The same class, swept through the screens a student reads. Each of these
// folded a failed read into something that looked like an answer: "nothing to
// review", "no results for X", "you're all caught up", and - in the notes studio
// - a spinner that never ended.

// Review (Cram's successor surface on dev; the cram view itself is gone): a
// failed read of progress + packs rendered as "No questions to review yet",
// which says the student has nothing rather than that we could not look.
const cram = read("src/components/osler/qbank/review-tab.tsx");
check(!/catch\s*\{[\s\S]{0,200}setState\("empty"\)/.test(cram), "review must not fold a failed load into its empty state");
check(/setState\("failed"\)/.test(cram), "review must record the failure");
check(
  cram.indexOf('state === "failed"') !== -1 &&
    cram.indexOf('state === "failed"') < cram.indexOf('state === "empty"'),
  "review must check the failure before the empty state",
);
check(/setAttempt\(\(n\) => n \+ 1\)/.test(cram), "the review retry must re-run the load");

// Global search: a failed index load rendered "No results for <query>", which
// reads as "this app does not have that topic".
const search = read("src/components/osler/global-search-panel.tsx");
check(/setIndexFailed\(true\)/.test(search), "search must record a failed index load");
check(
  search.indexOf("{indexFailed && (") !== -1 && search.indexOf("{indexFailed && (") < search.indexOf('t("search.noResults"'),
  "search must check the index failure before the no-results text",
);

// Notifications: a store that could not be read rendered "You're all caught
// up". The reader now gets the failure separately from the list the writers use.
const notifStore = read("src/lib/osler/notifications.ts");
check(/failed: true/.test(notifStore), "the notification store must report an unreadable store");
check(/export async function readNotificationsState/.test(notifStore), "the notification reader must expose the failure");
const notifHook = read("src/hooks/use-notifications.ts");
check(/readNotificationsState/.test(notifHook), "the notification hook must read the failure flag");
check(/readFailed/.test(notifHook), "the notification hook must expose the failure");
const notifPanel = read("src/components/osler/notifications-panel.tsx");
check(
  notifPanel.indexOf("readFailed ?") !== -1 && notifPanel.indexOf("readFailed ?") < notifPanel.indexOf('t("notif.empty")'),
  "the notification panel must check the failure before the empty state",
);
check(/onClick=\{\(\) => reload\(\)\}/.test(notifPanel), "the notification retry must re-read the store");

// Notes studio: refresh() had no catch, so a failed read left `loaded` false
// and the studio spun forever. It now says the notes could not be read.
const notesStudio = read("src/components/osler/notes-studio.tsx");
check(/setLoadFailed\(true\)/.test(notesStudio), "the notes studio must record a failed read");
check(
  notesStudio.indexOf("if (loadFailed)") !== -1 &&
    notesStudio.indexOf("if (loadFailed)") < notesStudio.indexOf('t("qbank.notes.empty.title")'),
  "the notes studio must check the failure before the empty notebook",
);
check(/setLoaded\(false\); void refresh\(\)/.test(notesStudio), "the notes retry must re-run the load");

for (const dict of ["src/lib/osler/i18n/en.ts", "src/lib/osler/i18n/ar.ts"]) {
  const text = read(dict);
  for (const key of [
    "review.loadFailed",
    "review.loadFailedHint",
    "search.indexFailed",
    "notif.readFailed",
    "notif.readFailedDesc",
    "notif.retry",
    "notes.page.loadFailed.title",
    "notes.page.loadFailed.body",
  ]) {
    check(text.includes(`"${key}"`), `${dict} is missing ${key}`);
  }
}


// --- content folders: one section missing is not a shorter library --------
// `loadContentForTypes` ignored every manifest that failed, so a whole category
// disappeared from review, learn and the hubs with nothing said. The loader now
// separates "not published here" (404, an answer) from "could not be read".
const content = read("src/lib/osler/content.ts");
check(/export function isFolderNotPublished/.test(content), "the loader must expose the not-published distinction");
check(/error\.status = res\.status/.test(content), "the manifest error must carry its HTTP status");
check(/if \(!isFolderNotPublished\(error\)\) failed\.add\(folder\)/.test(content), "a 404 must not count as a failed folder");
check(/failedFolders: \[\.\.\.failed\]\.sort\(\)/.test(content), "loadContentForTypes must report the failed folders");
check(/return \{ trees, failedFolders: \[\.\.\.failed\]\.sort\(\) \}/.test(content), "loadCategoryTrees must report the failed folders");

const cramLine = read("src/components/osler/qbank/review-tab.tsx");
check(/failedFolders/.test(cramLine), "review must show the partial-sections line");
check(/content\.sectionsFailed/.test(cramLine), "review must use the shared line, not its own copy");
check(/failedFolders(\.length)? \? "failed" : "empty"/.test(cramLine), "a failed folder with nothing to list is not an empty list");

const learnPage = read("src/components/osler/learn.tsx");
check(/Promise\.allSettled/.test(learnPage), "learn must settle each category on its own");
check(/setSectionsFailed/.test(learnPage), "learn must record a real folder failure");
check(/content\.sectionsFailed/.test(learnPage), "learn must show the same line");

const hub = read("src/components/osler/qbank/home-view.tsx");
check(/isFolderNotPublished\(err\)/.test(hub), "the qbank hub must treat a 404 as not published");

// The local fallback is offline-first by design, but it used to be silent:
// a remote manifest 500 rendered the bundled pack list as if it were fresh
// (QC round 4/5). The loader must record the substitution, the hub must
// name it with a retry, and a 404 must stay an answer, not a stale notice.
check(/manifestFallbackByFolder/.test(content), "the loader must record a local-manifest substitution");
check(/failure\.status !== 404/.test(content), "a remote 404 must not be recorded as a stale fallback");
check(/getCategoryTreeFallback\("quiz"\)/.test(hub), "the qbank hub must ask whether its tree is the local copy");
check(/testId="qbank-stale-banner"/.test(hub), "the qbank hub must render the stale-tree notice");
check(/loadTreeData\(true\)/.test(hub), "the stale notice retry must force a real refresh");
check(/if \(dataRef\.current\) setStaleTree\(true\)/.test(hub), "a failed refresh over a shown tree is a notice, not a dead hub");

// Round 6 generalised the notice: every hub sharing the silent-fallback
// loader renders the one StaleTreeBanner, named from the shared dictionary
// keys, and its retry forces a real refresh past the session cache.
const banner = read("src/components/osler/ui-primitives/states.tsx");
check(/export function StaleTreeBanner/.test(banner), "the stale notice is one shared component");
check(/content\.staleTitle/.test(banner), "the stale notice must be named from the dictionaries");
check(/content\.staleBody/.test(banner), "the stale notice must explain the local list");
check(/role="status"/.test(banner), "the stale notice must be announced, not just painted");
for (const dict of ["src/lib/osler/i18n/en.ts", "src/lib/osler/i18n/ar.ts"]) {
  const text = read(dict);
  for (const key of ["content.staleTitle", "content.staleBody"]) {
    check(text.includes(`"${key}"`), `${dict} is missing ${key}`);
  }
}
for (const [file, testId, retry] of [
  ["src/components/osler/flashcard-studio/index.tsx", "flashcards-stale-banner", "onRetry={retryStale}"],
  ["src/components/osler/osce-studio/index.tsx", "osce-stale-banner", "loadOsceData(true)"],
  ["src/components/osler/videos-studio/index.tsx", "videos-stale-banner", "loadTreeData(true)"],
  ["src/components/osler/library.tsx", "library-stale-banner", "loadLibraryData(true)"],
  ["src/components/osler/pdfs-studio.tsx", "pdfs-stale-banner", "load(true)"],
  ["src/components/osler/learn.tsx", "learn-stale-banner", "loadCounts(true)"],
]) {
  const text = read(file);
  check(text.includes(`testId="${testId}"`), `${file} must render the stale-tree notice`);
  check(text.includes(retry), `${file}: the stale retry must force a real refresh`);
  check(/getCategoryTreeFallback|getManifestFallbackByFolder|stale/.test(text), `${file} must ask whether its list is the local copy`);
}
// Round 8: the folder layer covers the hub home, so a folder opened over
// the local list carries its own notice (Q-Bank's banner sits above its
// folder stack and the Library's above its expanded folders, so those two
// were already visible). Dashboard aggregates read the same manifests and
// name the local catalogue the same way.
for (const [file, testId] of [
  ["src/components/osler/flashcard-studio/index.tsx", "flashcards-folder-stale-banner"],
  ["src/components/osler/osce-studio/index.tsx", "osce-folder-stale-banner"],
  ["src/components/osler/videos-studio/index.tsx", "videos-folder-stale-banner"],
  ["src/components/osler/pdfs-studio.tsx", "pdfs-folder-stale-banner"],
]) {
  const text = read(file);
  check(text.includes(`testId="${testId}"`), `${file} must render the stale notice inside the open folder layer`);
}
const dashboardPage = read("src/components/osler/dashboard.tsx");
check(/testId="dashboard-stale-banner"/.test(dashboardPage), "the dashboard must name its local aggregates");
check(/getCategoryTreeFallback\(type\)/.test(dashboardPage), "the dashboard must ask whether an aggregate source is the local copy");
check(/getCategoryTreeFallback\("library"\)/.test(dashboardPage), "the dashboard article count must ask whether its tree is the local copy");
check(/loadLeavesData\(true\)/.test(dashboardPage), "the dashboard stale retry must force the pack trees");
check(/loadArticleTree\(\{ force: true \}\)/.test(dashboardPage), "the dashboard stale retry must force the library tree");
check(/loadVideoTree\(\{ force: true \}\)/.test(dashboardPage), "the dashboard stale retry must force the videos tree");
check(/clearArticlesCache\(\)/.test(dashboardPage), "a recovered library must drop metadata walked from the local tree");
check(/clearVideosCache\(\)/.test(dashboardPage), "a recovered videos tree must drop lists walked from the local tree");
check(/cachedAllVideosList = null/.test(read("src/lib/osler/videos.ts")), "clearing the videos cache must drop the flattened list the dashboard counts");

const contentTreeHook = read("src/hooks/use-content-tree.ts");
check(/getCategoryTreeFallback\(type\)/.test(contentTreeHook), "the flashcard hook must ask whether its tree is the local copy");
check(/loadCategoryTree\(type, \{ force \}\)/.test(contentTreeHook), "the flashcard retry must bypass the session cache");
const videosLib = read("src/lib/osler/videos.ts");
check(/loadCategoryTree\("video", options\)/.test(videosLib), "the videos retry must bypass the tree cache");
const articlesLib = read("src/lib/osler/articles.ts");
check(/loadCategoryTree\("library", options\)/.test(articlesLib), "the library retry must bypass the tree cache");

const history = read("src/components/osler/session-history.tsx");
check(/isFolderNotPublished\(err\)/.test(history), "session history must treat a 404 as not published");
check(/qbank\.history\.treeFailed/.test(history), "session history must say the pack tree failed");
check(/setTreeAttempt\(\(n\) => n \+ 1\)/.test(history), "the session-history retry must re-run the tree load");

// --- epub highlights: an unmarked page is not a clean book ----------------
const epubHighlights = read("src/lib/osler/epub/highlights.ts");
check(/failed: true/.test(epubHighlights), "the highlight reader must report a failed read");
const epubHook = read("src/hooks/use-epub-highlights.ts");
check(/loadFailed/.test(epubHook), "the highlight hook must expose the failure");
const epubReader = read("src/components/osler/epub-reader.tsx");
check(/highlights\.loadFailed/.test(epubReader), "the reader must render the highlight failure");
check(/library\.epub\.highlightsFailed/.test(epubReader), "the reader must name the failure");

// --- the store: a failed hydration is not an empty store ------------------
const idb = read("src/lib/osler/idb-cache.ts");
check(/isCacheHydrationFailed/.test(idb), "the idb cache must record a failed hydration");
const storageFile = read("src/lib/osler/storage.ts");
check(/hydrationFailed\(\): boolean/.test(storageFile), "storage must expose the failed hydration");

const trackerStore = read("plugins/study-tracker/src/lib/store.ts");
check(/readFailed: boolean/.test(trackerStore), "the tracker store must expose a failed read");
check(/retryRead/.test(trackerStore), "the tracker store must offer a re-read");
const trackerPage = read("plugins/study-tracker/src/study-tracker-page.tsx");
check(
  trackerPage.indexOf("readFailed ?") !== -1 &&
    trackerPage.indexOf("readFailed ?") < trackerPage.indexOf('t("studyTracker.empty.title")'),
  "the tracker page must check the failure before the empty boards state",
);

check(/storage\.hydrationFailed\(\)/.test(history), "session history must check a failed store before its empty state");
check(
  history.indexOf("storage.hydrationFailed()") < history.indexOf('t("qbank.history.noSessions")'),
  "the sessions failure must be checked before the empty history",
);

// --- a rejected settings write is not a saved setting ---------------------
const createTab = read("src/components/osler/qbank/create-test-tab.tsx");
check(!/quizSettings\.save\(\{ progressResolution \}\)\.catch\(\(\) => \{\}\)/.test(createTab), "a rejected settings write must not be swallowed");
check(/qbank\.create\.settingsSaveFailed/.test(createTab), "a rejected settings write must say so");

for (const dict of ["src/lib/osler/i18n/en.ts", "src/lib/osler/i18n/ar.ts"]) {
  const text = read(dict);
  for (const key of [
    "content.sectionsFailed",
    "qbank.history.treeFailed",
    "qbank.history.treeFailedDesc",
    "qbank.history.sessionsUnreadable",
    "qbank.history.sessionsUnreadableDesc",
    "library.epub.highlightsFailed",
    "studyTracker.readFailed.title",
    "studyTracker.readFailed.desc",
    "qbank.create.settingsSaveFailed",
  ]) {
    check(text.includes(`"${key}"`), `${dict} is missing ${key}`);
  }
}


if (failures.length) {
  console.error(`FAIL - ${failures.length} load-state problem(s):`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log("OK  - failed loads show an error with a retry, not an empty list");
