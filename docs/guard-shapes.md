# What each guard reads: structure, text, or neither

A guard that reads source TEXT cannot tell a line of code from a line of prose.
That cuts both ways, and the two directions fail differently:

- **Over-report** — prose counted as code. A comment that mentions the thing
  fails the guard, and the build stops for a sentence. This happened on
  2026-12-20: `audit:modal-a11y` matched `role="dialog"` inside a comment and
  inside a selector string, and a production build stopped before the suite
  started. It was also already wrong on the tree — a comment in
  `admin-assistant-window.tsx` was being counted as a dialog, and passed only
  because an opt-out marker sat within the same eight-line window.
- **Under-report** — a commented-out or deleted thing still satisfies the
  guard. This is the silent direction: the guard tells you something is
  guarded after it has been removed.

## The split, measured 2026-12-20 on `dev`

198 scripts match `scripts/audit-*.mjs` or `scripts/test-*.mjs`:

- **141 parse** — esbuild (bundle and execute the module) or the TypeScript
  compiler (AST). A comment is not in the AST, so these cannot over-report.
- **55 read source text** — `readFileSync` plus regex or `includes`.
- **2 neither** — they check generated output rather than source.

## The text readers, by direction

**Over-report (fails loudly, can wait):** `audit-icon-buttons`,
`audit-button-fills` (JSX tags scanned in text, no comment stripping),
`audit-rtl-icons`, `audit-rtl-logical` (line-based, skip only their own opt-out
marker), `audit-admin-cohort` (a commented-out route would be counted as a
route — harmless direction, still wrong).

**Under-report (fixed 2026-12-20):** `test-qbank-tab-strip` (a commented-out
condition satisfied `src.includes`), `test-urworld-topbar-inset` (a commented-out
`className` or CSS rule satisfied the match), `test-docked-panel-escape` (a
commented-out handler satisfied the shape regex).

**Already correct:** `audit-image-loading` strips `//`, `/*` and leading-`*`
lines before matching — the pattern to copy for a text reader that must stay a
text reader.

## Fixing a text reader

`scripts/lib/code-text.mjs` blanks comments using TypeScript's PARSER, keeping
every offset and line number intact so a failure still reports the right line.
The parser, not the scanner: in JSX a comment lives inside `{/* ... */}`, and a
bare lexer loses track of when it is in text and when it is in an expression —
it walks straight past the very comment this exists for.

Prove the fix the same way every time: a fixture where the guarded thing exists
ONLY inside a comment. The fixed guard must fail there and still pass on the
real code; the old guard passing there is what shows the hole was real.
