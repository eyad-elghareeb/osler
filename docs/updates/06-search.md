# Search

Commits: `9650ed35` (index), `903dfb02` (palette), `115807af` (withdrawal),
`70d4e769` (raw-byte manifests), `91822bb2` (cohort slice), `956a328c` (cohort
titles), `5062d791` and `24cd4d5e` (what may be indexed), `0fd53a22` and
`8b636055` (cloze leak, capped packs), `8dda80aa` (test), `8b7cd4a2` (a hit
opens the question), `a24e0cb8` (the status reports the index's footprint)

## What it does now

Full-text search over published question text, in D1, next to the device's own
small index. Before this, search could only match what the device held: pack
titles, the student's notes, the settings and navigation catalog. It could not
find a question by its stem, it could not find a word the text does not spell the
way the student typed it, and it could not fold Arabic at all. A search for الم
missed ألم, كليه missed كلية, and a vocalised word was invisible.

The split is deliberate: the server index holds the text the device cannot hold
(every published stem, its options and its explanation, across every pack). The
client keeps its in-memory index for titles, notes, settings and navigation,
which is what keeps search working on a bundled instance with no Worker at all.

## The four tables

`0032_search.sql`

| Table | Job |
| --- | --- |
| `search_docs` | The original text and where it came from: what the student sees, what snippets are cut from, the provenance |
| `search_fts` | The folded text, FTS5, bm25 weights with the stem above the body |
| `search_vocab` | Typo candidates, by range scan |
| `search_state` | Per category: `indexed_at`, doc count, dirty flag, last error |

## Folding, measured rather than assumed

`search-normalise.ts` folds before FTS5 sees the text, because `unicode61` folds
none of the Arabic and even `remove_diacritics 2` leaves harakat in place and
tokenizes a vocalised word into single letters. The folds: Arabic letter variants,
taa marbuta, alef maqsura, hamza carriers, harakat, tatweel, Arabic-Indic digits,
Latin case and accents. The definite article is indexed both ways rather than
stripped, so صدر finds الصدر without a stemmer and الدم still finds itself.

The client and the Worker run the same function, so the device and the server
agree on what ألم means. `test:search-index` compares the two copies.

## What is indexed, and what must never be

`5062d791`, `24cd4d5e`, `0fd53a22`

The index started with question text only, because the extractor's own comment says
each further category needs an answer to "what does a hit open". The answer for two
more categories was "landing on the deck is good enough", so **flashcards and OSCE
stations** joined qbank. A hit now carries `kind` (the type) and `opens` (the
destination), because a card and a station have no page of their own.

The guard that matters is the answer side. Only the face a student sees before
answering is indexed: never a flashcard's back, never a station's hidden profile,
patient opening or rubric. A station must not be findable by searching its
diagnosis, and that is tested directly.

A cloze card made this concrete. Its stored text carries the answers inline
(`…treated with {{c1::digoxin immune Fab}}`), so indexing it verbatim made the hidden
term findable while the tool description and the student instructions promised the
answer side was never indexed. `stripCloze` removes the markup before the text can
become a title, body or snippet, using the same pattern as the app's `clozeIndices`
rather than a second dialect, with a test pinning the two against each other on
well-formed, hinted, multi-deletion and malformed input. A malformed cloze is left
exactly as the app leaves it: the student sees the raw text too, so indexing it
leaks nothing. The old test only asserted that the title contained the topic, which
is why it passed with the answer in the index.

Deliberately out, and written down so nobody "fixes" it:

- **Library** stays titles-only. Article bodies are not indexed, so there is no
  chunking decision, no section extraction, and a library hit is still the title
  match the app already does. `SEARCH_EXCLUDED` is checked at the top of
  `extractPackDocuments` rather than inside each extractor, so it holds even if
  someone later adds an extractor that would happily read an article's body,
  content or markdown field. A test feeds an article-shaped document through it
  (body, content, markdown, sections, even a stray `questions` array) and asserts
  the result is empty.
- **Written** has no student route that opens a pack by uid, so a hit would have
  nowhere to go.

Measured index cost: about 331 bytes per flashcard, 252 per station, 260 per
question, so a 100-card deck is about 34 KB of `search_docs`. The per-pack cap of
2,000 documents still applies.

## Capped packs are reported, not silent

`0fd53a22`, `8b636055`, migration `0036`

A pack carrying more items than the per-pack cap is indexed partially. That used to
be silent: the sweep stopped at the cap and the state row said "indexed, N
documents" as if the category were complete. Worse, the count of what was declared
was computed one level up, so 2,500 questions nested in a single passage read as one
item and lost 500 documents without a word.

- The flag is now set inside `push()`, at the exact line where a document is
  refused, and returned from there. `declaredItemCount` is gone.
- `RefreshResult` gains `cappedPacks`, the state row gains `capped_packs`
  (migration 0036), and the search status endpoint reports it, so "part of this deck
  is not searchable" is a fact the instance states rather than one a student
  discovers.
- The column's presence is a question put to the database, not an error message:
  `pragma_table_info('search_state')` once per handle, cached for the isolate, and
  both the read and the write choose their column list from the answer. So worker
  and migration can land in either order, and a failing write reports its own error
  whatever its wording.

## Ranking and typos

A token that matches nothing directly is retried against the row's own words
within a small edit budget, and those hits rank below every exact hit. On the
server the typo pass runs only when the exact pass matched nothing, and there
an Arabic token of five letters or more gets one edit: beside exact hits an
Arabic edit distance can match words that are different words, but against an
empty page a labelled correction (`السكير` → `السكري`) is the better answer.
The palette's local fuzzy match, which runs beside exact hits, stays Latin-only.

Query forms are wider than indexed forms, deliberately. A plural query also
searches its singular (`infections` finds `infection`, with `diabetes`,
`rabies` and friends exempted), and a bare Arabic token also searches its
conjunction-clitic forms (`صدر` finds `وصدر`). Both expansions are query-side
only: widening the indexed text would change every stored FTS body and the
next refresh would rewrite the whole index against the daily D1 write cap.
The palette matches the same way — a token must start a word in the row's
haystack, so `mi` no longer matches every row mentioning `vitamin`.

Ranking is bm25 (title weighted over body) plus title boosts: the title is
the query, starts with it, contains it as whole words, or contains each query
token as a word (article forms included, so `الم صدر` boosts a stem titled
`الم الصدر`). The publication filter that keeps withdrawn and unaffordable
packs out of results travels as one JSON bind per category (`json_each`), not
one bound parameter per published pack.

## The palette

Question hits merge into the same grouped list as the other kinds, with a
`question` kind at the top. Four outcomes are kept apart and only one of them is
"No results": matched nothing, not built, failed, and no Worker at all. A failed
local index and a failed server search each get a line and a retry.

A question result opens that question, not the top of its pack (`8b7cd4a2`). The
palette sends the question id with the pack (`?question=<q-id>` on the qbank
route), and `src/lib/osler/qbank/jump.ts` resolves it against the final question
pool — after the chapter, type, difficulty and progress filters, which is the pool
the runner will actually show. The pack's own question id is matched first, and
the indexed position is only a rescue for an id that has since left the pack: a
stale position must not land the student on a neighbour's question. When neither
resolves, the pack opens at its first question rather than at index 0, because a
silent fallback to zero looks exactly like a jump that worked. An explicit jump
also outranks a resumed position, and the session starts on that question instead
of showing the launch dialog the student has already answered by clicking the
result. `test:qbank-jump` pins the matching rules and the wiring, and it runs in
the build chain.

## The status reports the index's footprint

`a24e0cb8`

Search is the one part of this Worker that grows with what the owner publishes
rather than with how many students use it, so it is the part that can walk an
instance into a wall it cannot see. `GET /v1/admin/search/status` now answers with
`documentBytes` (the text the index itself stores for the cohort, summed from the
columns it writes), `databaseBytes` (the whole database as D1 reports it, which is
what the ceiling applies to), `ceilingBytes` (500 MB by default, overridable with
`D1_SIZE_CEILING_MB` on a paid instance), `usagePercent`, and a `warning` of `ok`,
`approaching` (70%) or `critical` (90%) — null when the size could not be read at
all, because a comforting zero is worse than an honest gap. No migration and no
new dependency: the library text stays out of the index exactly as it was.

## Withdrawal, which was the leak

`115807af`, `70d4e769`

The index kept serving whatever it held until the hourly sweep ran, so a student
could search a pack that had been unpublished and get its stem and snippet back for
up to an hour, flagged `stale: true` and served anyway. Worse, the no-manifest
branch wrote a clean zero-count state and left every row in place, so the panel
reported "indexed, 0 documents" while search still returned the old pack.

Three layers now:

1. A manifest write hands its new tree to the index and deletes the documents of
   packs the tree no longer lists, inside the publish path, wrapped so a failure
   can never fail the publish. New content still only marks the category dirty:
   indexing stays delayed, and a publish never waits on it.
2. Every query re-checks publication against the manifests, cached per isolate and
   keyed on the content version the manifest write records, so any publish or
   unpublish invalidates it immediately. The filter applies to the count and the
   page, so a total cannot include withdrawn rows. If the manifests cannot be read,
   the search fails rather than serving unverified results.
3. `refreshCategory` separates three endings instead of two: a missing manifest
   clears, a failed read is an error, a good read reconciles.

`70d4e769` closes the other door: an operator writing a manifest as raw bytes
changes what is published without going through the admin publish flow, so the
hand-off never ran. `propagateContentWrite` is the choke point those direct writes
go through, and it re-reads the manifest and reconciles from it.

## Cohorts

`91822bb2`, `956a328c`

Slice one put content, credentials and cache keys behind a cohort; the index
stayed instance-wide, so a cohort host answered "search unavailable" rather than
serve another batch's question text. The index is now a slice of the same two
tables per cohort (migration 0034), not a second index: the state row, the pack
deletes, the count and page queries, the dirty sweep, the publication filter and
the vocabulary the typo correction is drawn from are all scoped.

`956a328c` closes the title-shaped read that was still answering across cohorts:
the student branch of the content search filtered on status only, so a student on
one cohort's host could enumerate another batch's published pack titles, and a
title is content. The clause comes from one place, `contentSearchCohortScope` in
`tenant.ts`, which is the rule the content gate already applies. On the default
cohort the clause is empty, so a single-cohort deployment runs exactly the query
it always ran.

## Tests

`test:search-index` (both normaliser copies, folding, ranking), `test:search`,
`test:search-cohorts`, `test:search-scope-cohorts` (the clause builder against a
real SQLite registry with rows in two cohorts, then the handler asking for it),
and worker tests for withdrawal and the raw-byte path.

## What is not proven

The index has only been exercised on small fixtures. Nothing has measured it on an
instance with a full year of packs, and the reconciliation cost of a large publish
(one delete per withdrawn document, inside the publish path) is bounded by the
subrequest ledger but has not been timed against a real account.
