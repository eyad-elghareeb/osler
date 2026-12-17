# Cram mode

Every question and its answer in one scrolling list. Reach it from the top bar
(**Cram**) or `/cram/`.

Not a quiz, and deliberately not a session: it reads the question packs the
client already has, marks the ones this student has got wrong, and puts the
stem, the correct option and one line of why on one row.

## What it shows

| part of the row | where it comes from |
| --- | --- |
| the stem | the question, single-spaced and capped at 400 characters |
| the answer | `correct` for a single-answer question, `correctOptions` for a multi-select, as letter **and** text |
| one line of why | the first sentence of the explanation, capped at 160 characters on a word boundary |
| the group | the pack's title, or "what I got wrong" |

Two rules worth knowing, both in `src/lib/osler/cram.ts` and covered by
`npm run test:cram`:

- An out-of-range answer index is dropped rather than rendered as a letter that
  does not exist, and a question with no usable answer says so instead of
  inventing option A.
- An abbreviation (`e.g.`, `Dr.`) does not end a sentence, so the one-line why
  is not cut at the wrong place.

## Getting around

`j` / `k` or the arrow keys move the highlight, wrapping at both ends; `Home`
and `End` jump. The highlighted row scrolls itself into view. The toggle at the
top switches between grouping by topic and grouping by what you got wrong.

## What it reads, and what it cannot

Content comes from `loadContentForTypes(["quiz", "bank"])` — the same loader the
QBank hub uses, so a pack that has been opened once is already there. The
"missed" flag comes from the local progress records (`storage.allRecords()`, a
record with `correct === false`), so it needs no network and no new storage.

A pack whose content fails to load is counted and reported at the top of the
list rather than silently missing from it.

## Not built yet

- Filtering by pack, tag or difficulty. The list is everything loaded, grouped.
- A "hide the answer until I look" mode. Cram mode is for reading, not testing.
- Any server-side storage of the list. It is derived on the device, every time.
