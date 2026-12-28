# Backfilling a bank from a bundle file

A resource bundle (the format the MingMing reader opens) can be backfilled
into a D1 question bank straight from the admin panel: **Content →
Question banks → Backfill → A bundle file**. Pick the file, read the
summary, preview, confirm. Nothing is written before the preview, and the
confirm re-checks the preview's signature server-side, so what lands is
always the plan that was shown. Re-uploading the same file adds nothing
twice: questions are recognised by (source, row id) and by content.

## What file shapes are accepted

| Shape | What it is |
|---|---|
| `bundle.zip` | The bundle zipped: `manifest.json` plus the SQLite database the manifest names (`primaryDb`), at any folder depth. `media/` files are counted and reported, not copied (a bank question has no media slot yet). |
| `bundle.db` | The bare SQLite database (`.db`, `.sqlite`, `.sqlite3`), optionally with `manifest.json` selected beside it. Without a manifest, the file name becomes the source identity. |
| `export.json` | A JSON export in the bundle's own table shape (below). |
| `questions.json` | Plain questions JSON: `{ "label": "...", "questions": [{ "stem", "options", "correct", ... }] }` or a bare array. |

The database is read in the admin's browser (a small read-only SQLite
reader, `src/lib/osler/banks/sqlite.ts`); only the mapped questions are
sent to the Worker, through the same backfill preview/apply the pack and
PDF-review sources use. The command-line importer in `tools/` still works
for a bundle directory on disk and drives the same API.

Limits: one file ≤ 64MB (the database inside a zip ≤ 128MB unpacked),
≤ 20,000 questions and ≤ 120,000 answers per backfill, request body
≤ 16MB. An apply writes in passes under the per-pass D1 write budget and
shows progress; stopping mid-way leaves a preview of the remaining delta.

## The bundle format

`manifest.json`:

```json
{
  "manifestVersion": 1,
  "resourceId": "drillmed_General",
  "displayName": "DrillMed General",
  "publisher": "DrillMed",
  "version": "X (2025)",
  "primaryDb": "drillmed_General.db"
}
```

The database holds the content tables (the reader's own state tables —
Tests, logs, flags, Refs — are ignored):

- `Questions(id, question, explanation, corrAns, subId, sysId, pplTaken,
  corrTaken, title, questionType, questionFormatType, mediaName,
  otherMedias, parentQId)` — `corrAns` is the 1-based `Answers.answerId`
  of the correct option; `0` means no marker and the row is refused.
- `Answers(id, qId, answerId, answerText, correctPercentage)`
- `QuestionMeta(qId, source, originalId, examType, difficulty,
  subjectName, systemName, topic, hash, contentHash, extraJson)`
- `Subjects(id, name)`, `Systems(id, name)`

The same shape as JSON (what the admin dialog's sample download produces,
and what `export.json` above means):

```json
{
  "manifest": { "resourceId": "my_bank", "displayName": "My Bank", "publisher": "Me", "version": "1", "primaryDb": "my_bank.db" },
  "questions": [
    { "id": 1, "question": "Which enzyme is inhibited by aspirin?", "explanation": "COX-1 and COX-2.", "corrAns": 2, "subId": 1, "pplTaken": 0, "corrTaken": 0 }
  ],
  "answers": [
    { "id": 1, "qId": 1, "answerId": 1, "answerText": "ACE", "correctPercentage": 0 },
    { "id": 2, "qId": 1, "answerId": 2, "answerText": "Cyclooxygenase", "correctPercentage": 0 },
    { "id": 3, "qId": 1, "answerId": 3, "answerText": "HMG-CoA reductase", "correctPercentage": 0 }
  ],
  "meta": [{ "qId": 1, "originalId": "q-001", "difficulty": "easy", "subjectName": "Pharmacology" }],
  "subjects": [{ "id": 1, "name": "Pharmacology" }],
  "systems": []
}
```

## Rules the import holds

- **A zero is not a measurement.** `pplTaken`, `corrTaken` and
  `correctPercentage` are 0 on every row of the bundles seen so far; a
  zero lands as absent and the dialog says the numbers were not carried.
- **Refused rows are named**, in the file summary (no stem, no options, no
  answer marker, marker past the choices) and again in the preview
  (duplicates by source identity or content, repeats inside the file).
- **Identity is (source, row id).** Every bundle numbers from 1, so two
  bundles into one bank do not eat each other; the same bundle re-uploaded
  is recognised whole. `originalId` and `contentHash` ride along.
- **Scope is the bank's.** The target bank carries its cohort and semester;
  a scoped admin can only backfill banks in their batches (another
  cohort's bank answers 404). Every apply is audited with the source,
  platform, file name, format, cohort and counts.

## Licence note

The reference reader these bundles come from (MingMing) is AGPL-3.0.
Reading a data format to import it is fine; reusing its code is not.
Nothing here is copied from it: the mapper, the SQLite reader and the
dialog are Osler's own.
