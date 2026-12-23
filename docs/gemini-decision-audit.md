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

## Hard rule: this never reads a live instance

The audit runs off a **local copy** of the pack data. Reaching an instance is not a
default, a convenience flag, or something a script may do because it happens to be
read-only: it takes `--api` **and** `--allow-live`, and `--allow-live` is only ever
passed when a person has explicitly said so for that run. Without both, the harness
refuses and tells you to export the packs instead.

This is a rule, not a preference. Content reads look harmless — they are GETs on
published files — but they are still traffic against someone's instance, they show
up in its logs and its quota, and nobody asked for them. The same rule applies to
every later stage: the diagnosis pass reads aggregate statistics from the panel's own
export, never from a live query the audit makes itself.

Exporting the packs (one time, by whoever owns the instance, or by a person who says
yes) is enough for every check in this document:

```
node scripts/audit/qbank-decisions-audit.mjs --dir ~/audit-data/family --provider gemini
```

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

## Analytics — the diagnosis, not the measurement

Osler already measures difficulty: per-question choice counts
(`cloudflare/worker/src/question-stats-aggregate.ts`, dense per-option arrays with
a minimum sample), per-student attempts (`src/lib/osler/metrics.ts`), skip and flag
behaviour, and timing. A p-value computed from real responses is the truth about
how hard an item is. **The model cannot measure that.** It has never seen the
students, and asking it to predict difficulty from the text produces a number with
no ground truth that nobody can act on or audit.

What it can do is read the item *together with the measured numbers* and say why
the numbers look the way they do. That is a diagnosis, and the diagnosis is the
product.

### The primary analytics use: why is this item behaving this way?

One request per item. Shared input carries the item and the aggregate response
data the panel already computes; one `choice` question returns a diagnosis from a
closed list.

**Payload, exactly this and nothing else** (so it can be audited line by line):

- the stem, the options, which option is keyed, the explanation if there is one
- the pack and lecture title it claims to belong to
- per-option share of responses, overall and within the top 30% of scorers
- attempt count, skip rate, flag rate, median and p90 response time
- nothing else: no student ids, no usernames, no emails, no per-student rows, no
  timestamps, no session or device data, no free-text a student wrote

**The question** — `choice` over these options, each with a short description:

| key | diagnosis |
| --- | --- |
| `key_wrong` | the keyed answer is wrong |
| `ambiguous` | the stem is ambiguous, or two options are defensible |
| `distractor_better` | a distractor is genuinely more correct than the key |
| `not_taught` | the item asks something the lecture does not teach |
| `sound_hard` | the item is sound, it is simply hard |
| `sound_easy` | the item is sound but too easy — padding |
| `thin_data` | the data is too thin to say |

A second `score` question ("how much does the response pattern support this
diagnosis", 3 levels) is not worth a second request; `confidence` on the choice
already carries it.

**The pre-filter decides who gets a request.** Not every item: send the ones whose
statistics already look wrong —

- p-value far from the pack median, in either direction
- a distractor taking more responses than the key
- low discrimination (top-30% and bottom-30% answering alike)
- high skip or flag rate
- enough attempts to be real, or so few that the item is new

The panel computes all of these already; the pre-filter is arithmetic, free, and
runs on every item. In a bank of 1,861 that is a few hundred requests a term, not
1,861.

**The three outcomes, and what each one is for:**

1. **Statistics say hard, diagnosis says broken** (key wrong, ambiguous, distractor
   better, not taught) — a defect to fix. This is the class that produced the
   anaphylaxis question.
2. **Statistics say easy, diagnosis says sound but padding** — the item costs
   students time and teaches nothing. Worth retiring, and nobody notices it
   otherwise, because a high p-value looks like success.
3. **Agreement** — the item is hard because it is hard, or easy because it is easy.
   Leave it alone. Agreement is the majority case and the report should say so
   quietly rather than listing it.

The measured number stays the truth; the diagnosis is only a reason to look. The
report says "measured 22% correct, model diagnosis: key wrong (0.81)" and never
"model says this item is hard".

### The difficulty-estimate idea: drop it as a product, keep one narrow case

Estimating a band (easy / moderate / hard) from the content alone, and comparing it
to the measured p-value, was the earlier version of this. The diagnosis above
subsumes it: every case where the estimate and the measurement disagree is already
one of the diagnoses (broken, not taught, padding), and stated as a band it adds a
number nobody can check. In a panel it would become a second difficulty column
that disagrees with the real one, which is worse than not having it.

The one case it still covers is an item with no usable data yet — newly imported,
or a handful of attempts. There is no measurement to diagnose, so a content-implied
band is the only signal available, and it must be labelled as a prediction with no
ground truth, shown to the admin who is reviewing the import, and never mixed into
the difficulty column. That is a pre-publication advisory, not analytics.

### What would calibrate it

- **Band thresholds and diagnosis cut-offs**: the items where the measured number
  and the diagnosis already agree are the training signal. Take a few hundred
  answered items with clean statistics, hand-check the diagnosis on a sample, and
  set the cut-offs from that. Until then every threshold in this design is a guess
  and the report should say so.
- **The misfiling case** (`lecture_fit`) has labelled examples already: today's
  three tickets — two questions that belong to lecture 03, and one that belongs to
  no lecture in the course. Those three plus a sample of clearly-correct items are
  enough to set the lecture threshold before running the whole bank.
- **Recall on the answer key** can be measured directly: plant the known-wrong keys
  (the anaphylaxis one among them) in a sample and check the probability the model
  puts on the keyed option.

### Inputs it needs, all of which exist

`ChoiceCounts.c` per option and `t` totals from `question-stats-aggregate.ts`;
`QuestionRecord` accuracy and timing from `metrics.ts`; `difficulty` (1–5) per item
and pack; exam attempt counts; the pack roster from the qbank manifest. The one
thing missing is a top-30%/bottom-30% split per item — `ChoiceCounts` has the
per-option totals but not by scorer band, so that split needs a read (or a column)
before the diagnosis payload is complete.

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

The model pass is finished: all 52 packs, 1,858 items with a model answer (every
one of the 1,861 ids is covered; three rows were rewritten by a retry), 1.98M input
tokens, **$0.198 billed**, run off a local copy of the packs.

| what | count | share |
| --- | --- | --- |
| items the model flagged | 413 | 22.2% |
| items the deterministic checks flagged | 135 | 7.3% |
| flagged by both | 72 | 3.9% |
| model-only | 341 | 18.4% |
| checks-only | 63 | 3.4% |

By check: answer key 27 (model prefers a different option by a margin of at least
0.25), wrong lecture 39 plus 21 unsure, near-duplicate 294 (150 of them at 0.9 or
above), unfair item 78 (13 at 0.9 or above), same wording 90, no explanation 51,
duplicate option 2.

What the run shows:

- **The anaphylaxis item is caught for the right reason.** `fam-retained-famprac-q024`:
  0.90 on "None of the above" against 0.09 on the keyed "1 mg IM epinephrine". No
  option is correct and the model says so.
- **The margin rule removed the noise.** Under the old cut-off, 10 of 29 answer-key
  flags were "keeps the key but only at 0.4". With the margin rule the count is 27
  and every one names a different option.
- **The tag check is useless, measured.** All 39 misfiled-lecture flags have tags
  that name the pack's own lecture — the tag check passes on every one and the model
  contradicts it. Of the 28 that named a likely home, the tags name that home in 5;
  the other 11 said no lecture in the course covers the item.
- **Duplicates are the biggest single finding**: 294 model flags, 150 at 0.9 or
  above, against 90 by trigram alone. The high-probability ones checked by hand are
  the same question filed twice (`family-lec15-q024` "Babies born to hepatitis
  B–positive mothers should receive:" against `family-lec15-q030` "A baby delivered
  to a Hepatitis B carrier mother should receive:").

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
