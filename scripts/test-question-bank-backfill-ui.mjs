#!/usr/bin/env node
/**
 * The backfill screen writes nothing the admin did not see -
 * `npm run test:question-bank-backfill-ui`.
 *
 * The server makes preview and apply the same plan, but the screen can still
 * undo that: by applying without a preview, by dropping the signature, or by
 * showing a count with no way to see which questions it means. And a bank that
 * changed between preview and confirm must say so rather than look like a
 * failure.
 */
import { readFileSync } from "node:fs";

const failures = [];
const check = (ok, msg) => { if (!ok) failures.push(msg); };
const read = (p) => readFileSync(p, "utf8");

const dialog = read("src/components/osler/admin/question-bank-backfill-dialog.tsx");
const panel = read("src/components/osler/admin/question-banks-panel.tsx");
const api = read("src/components/osler/admin/admin-api.ts");

// ── nothing is written before a preview exists ─────────────────────────────
check(/if \(!body \|\| !preview\) return;/.test(dialog), "apply must refuse without a preview");
check(/let signature = preview\.signature;/.test(dialog) && /signature \}/.test(dialog), "apply must send back the signature the preview was issued with");
check(/setPreview\(null\)/.test(dialog), "a new source or bank must clear the old plan");
check(/disabled=\{busy\}/.test(dialog), "the confirm must not fire while a request is in flight");

// ── three lists, with reasons, never one bare number ───────────────────────
check(/preview\.sample\.slice/.test(dialog), "the insert list must show the questions, not only a count");
check(/preview\.skippedSample/.test(dialog) && /preview\.failedSample/.test(dialog), "skipped and failed rows must be listed");
check(/reasonLabel\(t, s\.reason\)/.test(dialog) && /reasonLabel\(t, f\.reason\)/.test(dialog), "each row must carry its reason");
check(/`admin\.banks\.backfill\.reason\.\$\{reason\}`/.test(dialog), "the reason keys must be mapped, not rendered raw");

// ── a changed plan is said out loud ────────────────────────────────────────
check(/questionBankBackfillPreview\(bank\.id, body\);\n        setPreview\(again\.preview\)/.test(dialog), "a refused apply must re-preview rather than leave a stale plan");
check(/role="alert"/.test(dialog), "the refusal must be announced");

// ── an empty outcome is not a dead button ──────────────────────────────────
check(/preview\.insert === 0 \?/.test(dialog), "zero to insert must be handled as an outcome");
check(/admin\.banks\.backfill\.nothingToInsert/.test(dialog), "zero to insert must say so");

// ── the panel opens it per bank and refreshes afterwards ───────────────────
check(/<QuestionBankBackfillDialog/.test(panel), "the panel must host the dialog");
check(/onApplied=\{\(\) => void load\(\)\}/.test(panel), "a finished backfill must refresh the counts");
check(/setBackfillFor\(bank\)/.test(panel), "each row must open the dialog for its own bank");

// ── the client and both dictionaries ───────────────────────────────────────
check(/questionBankBackfillPreview:/.test(api) && /questionBankBackfillApply:/.test(api), "the API client must cover preview and apply");
const DICTS = ["src/lib/osler/i18n/en-admin.ts", "src/lib/osler/i18n/ar-admin.ts"].map(read);
for (const key of [
  "admin.banks.backfill.title",
  "admin.banks.backfill.sourcePack",
  "admin.banks.backfill.sourceQuestions",
  "admin.banks.backfill.preview",
  "admin.banks.backfill.willInsert",
  "admin.banks.backfill.alreadyThere",
  "admin.banks.backfill.cannotInsert",
  "admin.banks.backfill.confirm",
  "admin.banks.backfill.nothingToInsert",
  "admin.banks.backfill.reason.fingerprint",
  "admin.banks.backfill.reason.missing_parent",
  "admin.banks.backfill.sourceFile",
  "admin.banks.backfill.fileError.no_database",
  "admin.banks.backfill.reportBody",
  "admin.banks.backfill.targetBank",
  "admin.banks.backfill.fileHint",
]) {
  check(DICTS.every((d) => d.includes(`"${key}"`)), `both dictionaries must carry ${key}`);
}

// ── a bundle file is a first-class source ──────────────────────────────────
check(/parseBundleFiles/.test(dialog), "the dialog must parse an uploaded bundle file");
check(/accept="\.zip,\.db,\.sqlite,\.sqlite3,\.json"/.test(dialog), "the picker must accept the bundle shapes");
check(/file\.counts\.refused/.test(dialog) && /file\.refused\.slice/.test(dialog), "rows refused while reading the file must be listed");
check(/fileName: file\.fileName/.test(dialog) && /format: file\.format/.test(dialog), "the file identity must ride along for the audit");
check(/admin\.banks\.backfill\.targetBank/.test(dialog), "the target bank (with its cohort/semester) must be choosable");
check(/role="progressbar"/.test(dialog), "a multi-pass apply must show progress");
check(/admin\.banks\.backfill\.reportBody/.test(dialog), "a finished apply must leave a result report");

if (failures.length) {
  console.error(`FAIL - ${failures.length} backfill screen problem(s):`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log("OK  - the backfill screen cannot write a plan the admin did not see");
