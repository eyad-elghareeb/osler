# Question banks

Commits: `0f2b2c1c` (registry, worker), `884ce70a` (registry, screen),
`50c1ea23` (per-bank table), `4c138edb` (source identity), `88db052a` (backfill),
`00fe9d8e` (backfill screen), `da6bbf42` (editor and list), `e4ec42cc` (render
fixes), migration `0031`

A second way to hold questions: not a pack of JSON in R2, but a table in a D1
database the Worker already has a binding for. Four slices, each landed with its
own tests and its own screen.

## The registry

`0031_question_banks` holds one row per bank: id, slug, name, `db_binding`,
`table_name`, `media_prefix`, status (draft/open/closed), timestamps, `created_by`.

Two rules carry the weight:

- **The binding must exist on this Worker**, read from the environment rather than
  a list in code, and a miss is a 400 that names the bindings that do exist. There
  is never a fallback to the core database: that would put one bank's questions in
  another bank's tables.
- **The table name reaches SQL**, so it is validated against a strict pattern on
  write and only ever resolved server-side from the stored row. It is not
  lower-cased on the way in, so an admin who typed capitals is told the name is
  wrong rather than silently given a different table.

Creating a bank is audited; a duplicate slug is a 409; a bad status is a 400. The
list also returns the available bindings, so the admin screen can say what it can
point at instead of offering a refusal as a surprise.

## A bank owns its table

`50c1ea23`. The table is created in the same request that writes the row, and the
row is removed if the table cannot be made, so a bank can never be a row pointing
at nothing. Creating it lazily would have left every read path guessing whether an
empty bank means "no questions yet" or "the table was never made", and that guess
reads as a working empty bank.

The list counts each bank in its own database (the row names the binding). A
missing table or a missing binding reports 0 with `bindingAvailable: false`
instead of taking the list down.

The count uses Arabic's own plurals rather than one template (لا أسئلة / سؤال واحد
/ سؤالان / {n} أسئلة / {n} سؤالًا), chosen by a pure helper so the rule is testable.

## Imported questions keep their own numbers

`4c138edb`. The table carries the source's identity, its set markers and its own
numbers, and keeps all of them apart from ours.

- **Identity**: `source_id`, `source_bank`, `source_platform`, `source_imported_at`,
  indexed on `(source_bank, source_id)`, which is what makes a re-import
  idempotent. Our id stays opaque and device-mergeable.
- **Sets**: `parent_q_id`, `question_type`, `item_index` (the position parsed from
  an "Item N of M" marker, 0 when a bank does not use one), indexed for fetching a
  set in order.
- **Numbers**: `ppl_taken`, `corr_taken`, `source_pass_rate`, `source_difficulty`,
  stored as they came. For an imported question these **are** the displayed pass
  rate and difficulty. Nothing recomputes a percentage from our attempts, and our
  attempts never overwrite them. Our attempt records remain a different fact, for
  student progress.
- **`choice_stats`** is nullable on purpose: the banks this format comes from store
  it as zero almost everywhere, so absent is the normal case and is never filled in
  with a guess.

## Backfill: one function for the preview and the write

`88db052a`. Given a source and what the bank already holds, it returns exactly what
would be inserted, what is already there and what cannot go in, each with a reason.
The preview route calls it; the apply route calls the same function again and
refuses if the answer changed, so an admin cannot confirm one thing and get
another.

- **Sources**: a pack already on the instance (read from R2), or questions handed
  in the body, which is how the PDF import review's accepted set reaches a bank
  without the Worker knowing where the review lives.
- **Duplicates are reported, never silently dropped**: by source identity, by
  content fingerprint (normalised stem plus options, markup and case ignored), and
  repeats inside the import itself. A question skipped by id still contributes its
  content, so a second copy under another id is recognised as already there.
- **Failures are named**: empty stem, no options, no correct answer, an answer
  index out of range, a set item with no parent.

The screen (`00fe9d8e`) shows three lists, not one number. Zero is an outcome, so
"0 will be inserted" says "Nothing to insert: everything in this source is already
in the bank" instead of offering a dead confirm button.

## The editor and the list

`da6bbf42`. `GET/POST /v1/admin/question-banks/:id/questions` and
`PATCH …/:qid`, validating through the same `validateQuestion` the backfill planner
uses, so a question the importer would reject cannot be typed in either. An update
never writes the source columns: an imported question's pass rate and difficulty
belong to the bank it came from.

The list shows, per question, either "From <bank> · source pass rate N%" or
"Written here", with the source's numbers labelled as the source's. Save is
explicit, no autosave, because a half-filled question is not worth keeping and an
invalid row would have to fail somewhere the admin is not looking.

The render pass caught the one thing reading had not: the editor was taller than
the viewport and Save sat below the fold. It caps at 85vh and scrolls now.

## What is not built

- ~~No import from a file into a bank~~ - done: the backfill dialog takes a
  bundle file (zipped manifest + SQLite, the bare database, or questions
  JSON), parsed in the browser; see `docs/bundle-backfill.md`.
- No export from a bank back to a pack.
- No per-bank media upload path beyond `media_prefix`.
- The only routes are under `/v1/admin/question-banks`. Nothing on the student
  side reads a bank yet: the exam runner still reads packs, and there is no
  student picker for banks in this range.
