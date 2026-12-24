# Reading PDFs: which parser runs, and what happens when it fails

An import of a past paper starts with a PDF and ends with text per page. Two
pieces of code can produce that text, and the admin import dialog picks between
them on every file.

| | Worker | Browser |
|---|---|---|
| Code | `cloudflare/worker/src/mcp/pdf-text.ts` | `src/lib/osler/pdf-import/pdf-text.ts` |
| Engine | `unpdf` (PDF.js text layer) | hand-written: page tree, FlateDecode, ToUnicode CMaps |
| Size | ~90 lines | ~1,400 lines |
| Runs when | the instance has a Worker and the file is under the size cap | always, as the fallback |
| Also used by | the MCP tools (`read_pdf`) | nothing else |

The browser reader exists because the app is a static export: it cannot load a
PDF library at runtime. The Worker can, and its engine is the same PDF.js text
layer without the maintenance. So the dialog asks the Worker first and keeps the
browser reader as the fallback.

## The endpoint

```
POST /v1/pdf/text[?maxPages=N]
content-type: application/pdf
authorization: Bearer <instance session token>

body: the raw PDF bytes
```

Answers `{ pageCount, pages, truncated }`, where `pages` is per-page text and
index 0 is page 1. It sits before the Worker's auth gate and does its own
`requireUser`, so it is not reachable signed out.

Limits, all enforced server-side:

| Limit | Value | Answer when exceeded |
|---|---|---|
| Body size | 20 MB (`MAX_PDF_BYTES`) | `413` |
| Page cap | 400, or the `maxPages` query value if lower | pages past the cap are dropped, `truncated: true` |
| Rate | 30 requests per window per IP (`pdf:text`) and per user (`pdf:text_user`) | `429` |
| Magic bytes | must start with `%PDF` (`looksLikePdf`) | `400` |
| Encrypted or unreadable file | — | `422`, generic message (parser detail stays in the log) |

## How the dialog decides

`src/lib/osler/pdf-import/remote-extract.ts` holds the rules, and it never
throws: every failure is an `{ ok: false, reason }` the caller falls back from.

1. `shouldTryRemote` refuses without a request when the instance has no cloud
   (`no-cloud`), when the operator set the flag to `false` (`disabled`), when the
   file is empty (`empty`), or when it is larger than the cap (`too-large`).
   There is no point uploading a file to be told no.
2. The request goes out with a 60-second abort timer. A network error or a
   timeout is `network`.
3. A non-2xx answer is `refused`, and so is a `200` whose body is not
   `{ pageCount, pages }` or whose pages are all blank. A wrong body is a
   refusal, not a result: the browser reader would produce something sane from
   the same file.
4. Anything other than a clean `ok` falls through to `extractPdfPages(bytes)`,
   the browser reader. The import is slower, and it works.

Two consequences worth knowing:

- A scanned PDF with no text layer comes back from the Worker as `refused`
  (all pages blank), so the browser reader runs and reports its own
  "no text layer" message. The dialog's scanned-file handling is unchanged.
- The browser reader's own warnings are only ever produced on the fallback
  path. A Worker-parsed import carries no warnings.

## Turning the Worker path off

Set `pdf.workerPdfExtraction` to `false` in the instance config. The dialog then
goes straight to the browser reader. This exists so a release can be backed out
without a deploy; the endpoint stays up either way, since the MCP tools use it.

Leaving the key out means on.

## Tests

- `cloudflare/worker/src/__tests__/pdf-text-upload.test.ts` — the endpoint:
  auth, size, magic bytes, page cap, rate limit, `422` on a file the parser
  refuses.
- `scripts/test-pdf-remote.mjs` (`npm run test:pdf-remote`, part of `prebuild`)
  — the decision rules and the fallback, with a stub fetch and no network.
- `scripts/test-pdf.mjs` — the browser reader, unchanged.

## A note on the roadmap

The v1.1 roadmap names `mcp/pdf-structure.ts` as the client-side parser this
work would replace. There is no such file: the client parses through
`src/lib/osler/pdf-import/parsers.ts` (`parseMcqText`, `parseWrittenText`) on
top of `pdf-import/pdf-text.ts`. The structured parse stays in the browser in
this slice; only text extraction moved.
