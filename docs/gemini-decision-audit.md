# Gemini Decision 2 in Osler — where it belongs, and the first slice

Status: design note + a read-only audit harness. Nothing deployed, nothing merged,
nothing written to any instance. Branch `audit/qbank-decisions`.

`gemini-decision-2` (Decisions API, released 15 Dec 2026) is not a text model. One
request carries one shared input (text, images, audio, video, PDFs, up to 262,144
tokens) and up to 1,000 typed questions — `noul` (yes/no probability), `choice`
(2–255 options, full probability map), `score` (ordered rubric). It returns
calibrated probabilities and **zero output tokens**. $0.10 per 1M input tokens,
shared input billed once per request, 120–170 ms.

Two consequences that shape everything below:

1. **No reasons.** There is no text to put in a report. Every "why" line has to be
   composed in code from the probabilities and the inputs ("model's best answer is
   C at 0.82; key says B at 0.11"). Any design that expects the model to explain
   itself is wrong for this API.
2. **No caching, no batch.** Each request is billed in full, so a per-item request
   must be small and carry only what the questions need.

### The reporting rule, for everything built on this model

The model returns numbers. It never returns words, and it never writes a sentence
that ends up in front of a person. So:

- **Every human-readable line is written by our code**, from the answers and the
  item it was asked about. It says what the model answered and how sure it was, in
  our words: "model's best answer is C (0.82); key says B (0.11)".
- **A report must not read as if the model wrote it.** No first-person phrasing, no
  "the model notes that…", no quoted justification attributed to the model. If a
  line was not computed by us from a probability, it does not go in the report.
- **A flag is a probability crossing a threshold, not a verdict.** The report says
  which threshold and what the probability was, so a reader can disagree with the
  cut-off instead of having to trust it.
- **Nothing is shown as an explanation unless a person wrote it.** Where a human
  reason exists (the admin's own note, the parser's warning), it is quoted as
  theirs; where it does not, the report shows the probability and the item, and
  says there is no explanation.

This is the difference between a useful audit and a plausible-looking one. A
sentence invented by a template that reads like judgment is the failure mode to
avoid, because it invites trust it has not earned.

## Where it belongs in Osler

Ordered by how much a wrong answer costs today.

### 1. Answer-key validation over a bank (the first slice)

Today the only check on a key is shape: `validateContent()` in
`cloudflare/worker/src/content-validation.ts` (called by the publish path,
`/v1/admin/content/validate` at `cloudflare/worker/src/index.ts:8656`, and the MCP
`validate_content` tool) verifies that `correct` is an integer inside the option
range. Nothing verifies the medicine.

The decision: **which option is the single best answer to this stem** — a `choice`
question whose criteria are the item's own options. The probability on the keyed
option is exactly "P(this key is right)". One request per item, and it shares its
input with three other questions (below), so it costs a fraction of a cent per
hundred items.

This is the class of bug that produced `fam-retained-famprac-q024` on the live
instance today: "first-line treatment of anaphylaxis", keyed `A. 1 mg IM
epinephrine`. The adult dose is 0.5 mg IM, so no option is correct. A shape
validator cannot see that; a probability over the options can.

### 2. Does this question belong to the lecture its pack claims

`QuizQuestion.tags` (`src/lib/osler/types.ts:162`) is free text written by whoever
imported the pack, and nothing cross-checks it against the lecture. Two of today's
three tickets were exactly this: a "model of consultation" question and a
"multidisciplinary communication" question sitting at the end of
`Family/Per Lecture/02 Family Practice Approach`, both belonging to lecture 03.

The decision is a `noul` — "is this testing content taught in *this* lecture" —
with the pack's own section titles in the input. When it fires, a second, cheaper
call (`choice` over the course's lecture list plus a "no lecture in this course
covers it" option) names the likely home. That second option is what handles the
anaphylaxis case honestly: nothing in Family teaches it, so the answer is "no home
in this course", not "nearest lecture".

The lecture list is already in the product: `/v1/curriculum` returns the tree the
study tracker uses. The audit reads the same names.

### 3. PDF import gating

`src/lib/osler/pdf-import/review.ts` already turns a parser draft into rows an
admin acts on, and `rowReady()` gates the import button on parser warnings ("no
answer found", "answer out of range"). Those are syntactic. The Decisions API
gives the same review screen two medical gates for the price of the input:

- `noul` — "does the marked answer follow from the stem and options"
- `noul` — "is the stem self-contained, or does it refer to a figure/table the
  parse dropped" (the commonest real failure of a PDF parse)

Run over `buildQuizReview()`'s rows before import, that turns "412 imported, 9
weird" into "412 importable, 3 held", where each hold shows the probability and
the composed line from our code — the parser's own warning is the only place a
sentence appears that a program did not compose here. The import dialog
(`content-studio/pdf-import-dialog.tsx`) already has a per-row state for this.

### 4. Support-ticket routing

`TicketContext` (`src/lib/osler/support.ts:64`) already carries `packUid`,
`packTitle`, `qid`, `questionExcerpt` and `selectedAnswer` when a student reports
from inside a question — so for in-question reports, routing is already solved and
the model adds nothing. The gap is the free-text body: a student writing "this
question is wrong, the answer should be B" from the general contact form, with no
context. There the decision is a `choice` over "which pack" (52 options for
Family) plus `noul` "is this about a question at all" — and, because the body is
short, it is cheap.

Worth building only after 1 and 2: ticket volume is low (three tickets today), so
the saving is small. The value is that it also flags *content* bugs automatically
instead of waiting for an admin to read them.

### 5. Is this book-crop image the passage the explanation cites

Explanations carry cropped figures (`explanationImages`, `ContentImage`), and
`questionAssetBase` resolves them from the pack folder in R2. Nothing checks that
the crop shows what the explanation says it shows.

This is the one place where a multimodal decision model has no cheap substitute:
input = the image + the sentence that cites it, question = `noul` "does this image
show the passage/figure described". Cost is the image tokens (~260–520 per page at
`low`/`medium` resolution), so it is affordable per-image, not per-bank.

Real, but it is a content-QA pass on a few hundred crops, not a standing gate.

### 6. Near-duplicate detection — mostly already solved

`src/components/osler/admin/editors/duplicates.ts` already does this well:
`normalizeStem`, `trigramSimilarity`, `findIntraPackDuplicates` (on save),
`buildShingleIndex` + `findLibraryMatches` (library scan). It is free, local, and
runs in the editor.

What trigrams miss is the same fact asked from a different angle — "the main
advantage of frequent multidisciplinary communication" against "an integrative
care meeting aims to…". That is a real gap, but it is a *second* pass: run the
lexical scan first, and ask the model only about the top-k lexical neighbours (the
harness sends 8). Never ask the model to scan a whole pack for duplicates — that
is 52 inputs per item for a judgment trigrams already make cheaply.

## Where it is not worth using

- **Difficulty, pass rates, discrimination.** Arithmetic on data Osler already
  records (`src/lib/osler/metrics.ts`, `cloudflare/worker/src/question-stats-aggregate.ts`).
  A probability model over a question it has never seen cannot tell you how
  students performed. Use the measured numbers.
- **Ranking a bank by "quality".** A score rubric here produces a number nobody can
  act on and nobody can audit. The four closed questions above are actionable;
  a 0–5 quality score is not.
- **Generating anything.** Explanations, rewrites, new questions: that is
  `gemini-3.5-flash-lite` / `gemini-4-*` through the existing transport, not this
  model.
- **Deciding to delete.** Every flag this produces should open a human decision,
  not perform one.

## Analytics — which judgments are worth a model call

Osler already records per-question choice counts (`question-stats-aggregate.ts`,
`groupChoiceRows`, dense per-option arrays with a minimum sample), per-student
attempt records (`QuestionRecord` in `metrics.ts`, aggregated by topic and by
difficulty), exam attempts, and AE analytics events (`ae-analytics.ts`). The
question is which *judgments* over that data are worth a model call.

**Worth it — "is this question too hard, or is it broken?"**
A p-value alone cannot separate "obscure fact, 22% correct" from "two defensible
answers, 22% correct". The split is cheap to make: compute the numbers in code
(share correct, distractor concentration, point-biserial against the rest of the
pack), then send only the questions that sit in the bad zone to the Decisions API
with the item text and the observed distribution as input:
- `noul` "does this item have a defect that makes it unfair as written"
- `choice` over "obscure but fair / broken key / ambiguous stem / two defensible
  answers / fine"
That is a few hundred items a term, not a bank. This is the analytics use I would
build first, and it is the one that would have caught the anaphylaxis question
before a student did.

**Worth it — "does this bank's measured difficulty disagree with the numbers it
was imported with?"**
Not a model question at all: it is a join between the source metadata and the
measured distribution, and the *output* is a flag. The model's only role is the
same adjudication as above once the disagreement is found. Do the comparison in
SQL.

**Noise — "does this student's pattern mean the pack is misfiled?"**
A pack's identity is a property of the content, not of one student's answers. One
student's odd pattern is a student signal (they guessed, they skipped, they were
rushed). The pack-level question is already covered by check 2 above, run over the
content. Skip this one.

**Noise — "is a pack's drop in use a content problem or a term ending?"**
That is a calendar join plus a trend line, not a judgment: the term boundary is
known, and if it is not, the model cannot know it either. Build the term calendar
into the analytics query instead.

**Inputs it would need, all of which exist today:** `question-stats-aggregate`
choice counts at admin sample size, `QuestionRecord` accuracy per question,
`difficulty` (1–5) per question and pack, exam attempt counts per pack per week,
and the pack roster from the qbank manifest. The one thing missing is a
per-question *distractor* summary (which wrong option attracts) — `ChoiceCounts.c`
already has it per option, so it needs a read, not a schema change.

## The first slice, built and run

`scripts/audit/qbank-decisions-audit.mjs` — read-only, no dependencies beyond Node
22's `fetch`.

- Loads packs from the public content API (`/v1/content-manifests/qbank/…` and
  `/v1/content/qbank/…`, GET only) or from a local directory.
- Per item, one Decisions request with four questions: `answer_key` (choice over
  the item's options), `lecture_fit` (noul), `stem_defect` (noul), `duplicate_of`
  (choice over the 8 lexically-nearest siblings plus `none`).
- Stage 2, only for items flagged by `lecture_fit`: `choice` over the course's
  lectures plus `L00` "no lecture in this course covers it".
- Deterministic pre-checks that need no model: key out of range, duplicate option
  text, empty explanation, empty stem, trigram duplicates (the same measure as
  `duplicates.ts`), tag/title mismatch, and chapter ranges that do not match the
  question count.
- Writes `report.md` (per pack, per item: the flag, its probability, and a reason
  line composed in code from the answers) and `results.json`. Nothing in the
  report is model text; the report header says so, and the `provider` field names
  whether any model ran at all.

Run against the live bank today (`--provider skip`, so the model columns are
absent, not empty):

```
packs 52 · items 1861 · est. 2,137,561 tokens · est. $0.21
items with at least one flag: 137 (7.4%)
  same wording (>=0.85 trigram)   91 items / 49 unique pairs
  no explanation                  53 items
  duplicate option                 2 items
  chapter range != question count 17 packs
```

Those numbers are real and actionable on their own. The 49 pairs include verbatim
duplicates inside one pack (`family-lec02-q003` and `q006` are the same stem with
different punctuation), and the 17 chapter mismatches are the same shape of bug as
the "chapters end at 47, pack has 48" one from today.

The model pass is not run yet: **there is no Gemini API key anywhere I can reach**
— not in the repo, not in the environment, not in the vault (the vault holds the
GitHub token, Notion, the Osler admin/MCP tokens and the instance login, no AI
key). The harness runs end to end against a replay fixture
(`scripts/audit/fixtures/decisions-replay.json`) to prove the request building,
parsing, thresholds, stage 2 and report rendering; that fixture is labelled as
canned output in the report header and is not a finding.

To run the real pass:

```
GEMINI_API_KEY=... node scripts/audit/qbank-decisions-audit.mjs \
  --api https://osler-cloud.eyad-elghareeb.workers.dev \
  --course Family --group "Per Lecture" --provider gemini --out /tmp/family-audit
```

## Cost

Measured from the real bank, not estimated from a guess: 1,861 items, 2.14M input
tokens with the actual prompt shape (shared input ≈ 1,150 tokens per item: the
item, its 8 neighbours and the pack's section titles). At $0.10/1M that is
**$0.21 for the whole Family Per Lecture bank**, stage 2 included (~$0.01 of it).

The Decisions API has a free tier that covers this outright; the paid figure
matters only for a scheduled run. A nightly whole-bank pass is $6.40/month at
paid rates — cheap enough that the constraint is review time, not spend.

Adding image checks (book crops) is the only place cost jumps: ~260 tokens per
image at `low` resolution, so a 300-crop pass is ~80k tokens, still cents.

## What the model needs from the app to be usable in-product

Not needed for the audit script, needed before any of this appears in the admin app:

1. **The transport cannot reach the Decisions API.**
   `GeminiEndpoint` in `src/lib/osler/gemini-transport.ts:17` is
   `generateContent | streamGenerateContent | countTokens | models`, and the
   Worker proxy allowlist is the same three, hard-coded at
   `cloudflare/worker/src/index.ts:11261`. Decisions is `POST /v1beta/decisions`
   with `{model, input, questions}` — a different path shape, not
   `/models/{model}:{endpoint}`. Both need extending, with the proxy building the
   decisions URL separately.
2. **Model list.** `src/lib/osler/gemini-models.ts` is a list of generation models
   offered to users; `gemini-decision-2` is not one of them and must not appear in
   the tutor/OSCE model pickers. It needs its own constant and its own capability
   flag, not another row in `GEMINI_MODELS`.
3. **Gateway.** `geminiApiBase()` (`src/lib/osler/gemini-url.ts:12`) already routes
   browser-direct calls through an instance AI gateway when configured; decisions
   calls should use the same base so an instance keeps its logs and rate limits.
4. **Thresholds.** The values in `THRESHOLDS` are guesses. The docs are explicit
   that Decision 2 probabilities are calibrated but that cut-offs must be tuned on
   labelled examples, and that adding or removing sibling questions shifts
   numbers slightly. The first real run should hand-label ~100 items (today's three
   tickets are a start) and set the cut-offs from that.
5. **What the screen says.** Any admin surface built on this shows the
   probability, the threshold and the composed line, and never renders a model
   answer as a sentence in the model's voice. The rule above is a UI rule as much
   as a report rule.
6. **Where it runs.** Content QA should run server-side (a script or a Worker
   cron), not in the browser: it needs the whole bank, not one open pack, and it
   must not depend on a student's key.
