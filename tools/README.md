# Importing a question bank from a resource bundle

A bundle is a directory a reader app can open: `manifest.json`, a SQLite file
named by `primaryDb`, an icon and a `media/` folder.

The easy way is the admin panel: **Content -> Question banks -> Backfill ->
A bundle file** takes the zipped bundle, the bare `.db`, or a questions JSON
and backfills it with a preview (see `docs/bundle-backfill.md`). This tool is
the command-line equivalent for a bundle directory on disk; it reads one into
a D1 question bank on an Osler instance through the same API.

```bash
# 1. build the mapper (TypeScript, shared with the app)
npm run build:bundle-mapper

# 2. look before you write
node tools/import-bundle.mjs /path/to/bundle --bank <bankId> --dry-run

# 3. import through the API (preview, then apply with the preview's signature)
OSLER_API_BASE=https://your-instance OSLER_TOKEN=<admin bearer> \
  node tools/import-bundle.mjs /path/to/bundle --bank <bankId>
```

The dry run prints what the bundle holds, what mapped, what was refused and
why, and which numbers the bundle did not carry. It writes nothing.

## Why the parse happens here

A Worker cannot open a SQLite file. The admin dialog parses the file in the
browser with a small read-only SQLite reader; this tool uses Node 22's
`node:sqlite`. Either way the read costs no dependency at all - nothing to
licence, nothing to bundle - and both drive the same backfill API. The plan,
the duplicate rules, the refusals and the confirm-before-write are therefore
the tested ones, not a second implementation that could drift.

## What the importer will not do

- **It will not turn a zero into a measurement.** `pplTaken`, `corrTaken` and
  `Answers.correctPercentage` are 0 on every row of the bundles seen so far. A
  stored 0.0 reads as "0% got this right", which is false, so a zero lands as
  absent and the dry run says which numbers the bundle left empty.
- **It will not drop a row silently.** A question with no stem, no choices, no
  answer marker or a marker past the end of its choices is refused with a
  reason and listed.
- **It will not copy another app's code.** The format is a data format; the
  importer is ours. Nothing is vendored, linked or bundled from the reader that
  defined it.

## Licence note

The reference reader these bundles come from (MingMing) is AGPL-3.0. Reading a
data format to import it is fine; reusing its Rust or JavaScript is not. Do not
copy code from it into this repository.
