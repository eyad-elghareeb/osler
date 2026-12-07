# What this archive contains

One tree, three work streams merged on top of the 41-step base archive
(`osler-main-patched-e7fe2320.zip`). Every stream below already passed its own
gates before this integration; this page is the index, not the proof. The proof
(apply order, conflict resolutions, gate output, what could not be run) is in
`osler-merged-integration.md`, delivered next to this archive.

Base: 41 reviewed patches, 1038 tracked files.
This archive: 1044 tracked files (6 added, 76 touched).

| # | Stream | Feature | Finding IDs | Files |
|---|--------|---------|-------------|-------|
| 1 | AUTH-03 completion | An email change requires the current password | AUTH-03 | 7 |
| 2 | Content Studio PDF import | Import from PDF: a past paper or lecture PDF becomes a draft pack, parsed in the browser | (feature, no audit finding) | 10 (5 new) |
| 3 | UI, accessibility and RTL polish | Eight batches of UI/UX, accessibility and RTL fixes | DS-01, DS-02, DS-05, A11Y-01, A11Y-02, A11Y-03, A11Y-04, A11Y-05, A11Y-06, A11Y-07, A11Y-09, A11Y-10, A11Y-14, A11Y-16, A11Y-17, A11Y-18, UX-05 | 66 (1 new) |

## 1. AUTH-03: an email change requires the current password

Closes the last open step of the 42-step set (step 2 was held back).

- **Worker** (`cloudflare/worker/src/index.ts`): `PATCH /v1/account` now needs the
  current password when the address changes on an account that has one. Without
  it, a stolen session could move the account to an attacker's address and finish
  the takeover through "forgot password". `has_password = 0` accounts (Google or
  one-time-code sign-in) are exempt.
- **Client API** (`src/lib/osler/cloud.ts`): `updateCloudAccount` accepts an
  optional `currentPassword`.
- **Profile form** (`src/components/osler/settings/account-section.tsx`): a
  "Current password" field appears only while the typed address differs from the
  stored one, on accounts with a password. A 401 lands on the field, which keeps
  focus, the typed password, the name and the address.
- **Strings** (`src/lib/osler/i18n/en.ts`, `ar.ts`): three keys,
  `settings.account.emailChangePassword`, `.emailChangePasswordHint`,
  `.currentPasswordIncorrect`.
- **Docs** (`docs/api-reference.md`): the field is documented on `PATCH /v1/account`.
- **Manifest** (`APPLIED-CHANGES.md`): the archive's own change list stops saying
  AUTH-03 is missing.

## 2. Content Studio PDF import

Feature name in the UI: **Import from PDF** (`admin.studio.pdfImport`).

- New: `src/lib/osler/pdf-import/pdf-text.ts` (in-browser text extraction),
  `parsers.ts` (MCQ and written-question parsing), `review.ts` (review state,
  pack body), `src/components/osler/admin/content-studio/pdf-import-dialog.tsx`
  (the dialog), `scripts/pdf-import-smoke.ts` (pipeline smoke test).
- Additive: the dialog is wired into `content-studio.tsx`, the toolbar button into
  `explorer-toolbar.tsx` (gated on `capabilities.manageUsers`), four admin strings
  into `en-admin.ts` / `ar-admin.ts`, and one script into `package.json`
  (`npm run smoke:pdf-import`).
- The PDF is parsed on the device. Only the parsed questions reach the server, and
  they land as drafts through the same upload path the bundle dialog uses.
  Publishing stays a separate step.

## 3. UI, accessibility and RTL polish

The set's own changelog names eight batches. Its files are 66, of which
`scripts/audit-icon-buttons.mjs` is new.

- **Batch 1, colour and contrast (DS-01, DS-02, DS-05):** active-chip labels move
  from the fill token `--primary` to the text token `--primary-bright`; four
  palettes gain or raise `primaryBright`; `audit:colors` now asserts the label
  pair (672 checks); the active bottom-tab label and the UWorld time-up header
  follow the same rule.
- **Batch 2, answer choices (A11Y-01, A11Y-18):** radiogroup and radio semantics
  for QBank choices, `sr-only` correctness text, one `role="status"`
  announcement, and a new `qbank.strike` binding (default `X`).
- **Batch 3, accessible names (A11Y-02):** sixteen icon-only buttons labelled in
  both locales, plus `npm run audit:icon-buttons`, wired into `prebuild`.
- **Batch 4, dialogs (A11Y-03, A11Y-04):** the camera overlay becomes a real
  modal dialog (focus taken, Tab trapped, Escape closes, focus restored); the
  admin lightbox gains a title and named zoom buttons.
- **Batch 5, shell navigation (A11Y-17, A11Y-07):** a "Skip to main content"
  link first in the shell, and focus moves to `<main>` on a view change.
- **Batch 6, states (UX-05):** a failed Library article fetch shows the shared
  `ContentUnavailableState` with a working retry on desktop and mobile.
- **Batch 7, forms (A11Y-09, A11Y-10, A11Y-14, A11Y-16):** `id`/`htmlFor`, `name`
  and `autoComplete` on the change-password fields; a label and described-by hint
  on the reset-all confirmation; named AI and OSCE composers; one `autoFocus` per
  login view.
- **Batch 8, navigation semantics (A11Y-05, A11Y-06):** the mobile tab bar is a
  plain `<nav>` with `aria-current`; desktop nav items are `<Link>`s that still
  route through `navigate()`.

## Gates run on this exact tree

`npx tsc --noEmit` clean, `eslint` on all 68 touched lintable files clean, worker
`tsc --noEmit` clean, worker suite 693/693 passing (49 files), and all twelve repo
audits green: colors (672/672 pairs, 0 failures), themes, config-themes, guard,
button-fills, i18n (5380 en / 5380 ar), prefix, admin-errors, admin-jargon,
icon-buttons, bundle, route-ready.

Not run, and not claimed: no `next build`, no browser pass, no live Gemini call.
