# Contributing to Osler

Thanks for taking a look. This file is the short version: how to get the app
running, the conventions the codebase actually follows, how to add content, and
what a pull request needs to pass.

By taking part you agree to the [Code of Conduct](CODE_OF_CONDUCT.md). For
security issues, read [SECURITY.md](SECURITY.md) first and do not open a public
issue.

Longer guides: [`docs/contributing.md`](../docs/contributing.md),
[`docs/forking.md`](../docs/forking.md), [`AGENTS.md`](../AGENTS.md) (the
machine-readable convention file used by coding agents).

## 1. Get it running

Node 22 is required (`.nvmrc`).

```bash
npm install
npm run generate-manifests
npm run dev
```

The app is fully usable with no backend. If your change touches accounts, sync,
exams or admin, also start the Worker:

```bash
cd cloudflare/worker && npm install && cp .dev.vars.example .dev.vars
npm run db:migrate:local && npm run dev
```

and run the frontend with `npm run dev:full` from the repo root. Setup details
are in [`docs/contributing.md`](../docs/contributing.md#3-development-setup).

## 2. Conventions you can infer from the code

**Language and types.** TypeScript everywhere, `strict: true` with
`noImplicitAny: false` (see `tsconfig.json`). Import through the `@/` alias.
Note that `next.config.ts` currently ignores type errors during `next build`,
so run `npx tsc --noEmit` yourself before opening a pull request.

**Client components.** Almost every component is `"use client"`. The app is a
static export: there is no server runtime, no API routes and no middleware.
Anything that needs a server belongs in `cloudflare/worker`.

**Bilingual by rule.** Every new English string ships with its Arabic
translation in the same commit. UI strings live in
`src/lib/osler/i18n/en.ts` and `ar.ts`; admin strings in `en-admin.ts` and
`ar-admin.ts`. Keys are flat and dot-namespaced (`qbank.session.pause`). Run
`npm run audit:i18n` and `npm run i18n:check` before pushing.

**Use the primitives.** Reach for `src/components/osler/ui-primitives/`
(`PageHeader`, `SectionHeading`, `FormField`, `EmptyState`,
`ContentUnavailableState`, `LoadingState`, `Pill`, `SegmentedControl`,
`StatTile`) before writing new markup. Buttons come from
`src/components/ui/button.tsx` and accept a `loading` prop that disables and
spins in one step.

**Tokens, not hex.** Colours come from the CSS custom properties in
`src/app/globals.css` (`text-muted-foreground`, `bg-card`, `border-border`,
`--primary`, `--primary-bright` for small text on tinted fills). The built-in
light and dark themes plus every palette under `themes.custom` in
`public/osler.config.json` are driven from those properties, so a hardcoded
colour will break at least one of them. `npm run audit:colors` checks the
pairs.

**RTL by construction.** Use logical utilities (`ps-`, `pe-`, `ms-`, `me-`,
`start-`, `end-`) rather than `left`/`right`. Icons that point somewhere flip
with `rtl-flip-x`. Test any new screen with `<html dir="rtl">`.

**Touch and feedback.** Interactive elements call `haptic()` from
`src/lib/osler/native`. Keep hit areas at least 40px on mobile.

**Accessibility baseline.** Every icon-only button needs `aria-label`. Modals
use the `Dialog`/`Sheet` primitives rather than a positioned `div`, so focus
traps and Escape work. Form fields get a `<label htmlFor>` or an `aria-label`.

**State and storage.** Persistent local state goes through
`src/lib/osler/storage.ts` (versioned, migrated, namespaced). Do not touch
`localStorage` directly from a component.

**Comments explain why.** The codebase is dense with comments that record the
bug a line prevents. Keep that style; a comment that restates the code gets
deleted in review.

## 3. Adding a question bank

Content is data, not code. A pack is a directory of JSON files under
`public/osler-content/`, and manifests are generated from the directory tree.

1. Create the pack and chapter folders:

   ```
   public/osler-content/qbank/<pack-slug>/<chapter-slug>/questions.json
   public/osler-content/qbank/<pack-slug>/<chapter-slug>/images/…
   ```

2. Write `questions.json` in the shape the loader expects (`type: "quiz"`,
   `questions[]` with `id`, `question`, `options`, `correct`, `explanation`,
   optional `images` with `src`/`alt`/`caption`). Copy an existing file such as
   `public/osler-content/qbank/cardiology/acute-coronary/questions.json`.

3. Reference images relatively (`"src": "images/ecg-1.png"`) and always give an
   `alt` string. Markdown and KaTeX are allowed in `question` and `explanation`.

4. Rebuild the manifests:

   ```bash
   npm run generate-manifests
   ```

5. Check it in the app: QBank, the new pack, one question, submit, read the
   explanation. Then check the Arabic UI if the pack contains Arabic text.

The full authoring reference, including flashcards, OSCE stations, articles and
bulk import, is [`docs/skills/osler-content-authoring.md`](../docs/skills/osler-content-authoring.md).

If you are donating content, add yourself as `author` once that field exists
(see [`docs/NOTICE.md`](../docs/NOTICE.md)). Until then, say so in the pull request description so credit
can be recorded.

## 4. Issues are the backlog

Planned features and bugs that are not fixed immediately live as
[GitHub issues](https://github.com/eyad-elghareeb/osler/issues), not in chat
threads or `// TODO` comments. That list is both the project's memory and the
map for contributors looking for somewhere to help:

- [`help wanted`](https://github.com/eyad-elghareeb/osler/labels/help%20wanted)
  — work a maintainer would welcome an outside pull request for.
- [`good first issue`](https://github.com/eyad-elghareeb/osler/labels/good%20first%20issue)
  — scoped starter work with enough context to begin.
- `planned` — accepted work that has not started. `deferred` — known work
  intentionally postponed, with the reason recorded on the issue.
- `area: …` labels group issues by surface (admin, calculator, docs,
  performance, accessibility, i18n/RTL, plugins, QBank).

Found a bug you are not fixing now, or planning a feature for later? Open an
issue with the problem, reproduction or evidence, intended scope, acceptance
criteria, and code starting points, so someone else could pick it up cold.
Before starting on an existing issue, comment on it so two people do not build
the same thing, and link it from your pull request with `Fixes #…`.
Security vulnerabilities are the one exception: never a public issue, follow
[SECURITY.md](SECURITY.md).

## 5. Submitting a change

1. Open an issue first for anything larger than a bug fix, so the approach is
   agreed before you write it.
2. Branch from `dev` — never from or into `main`. `dev` is the integration
   trunk; `main` is the released line and only moves by maintainer release.
   Keep the diff focused, one topic per pull request, and target your pull
   request at `dev`.
3. Commit style: one logical change per commit, a short imperative subject
   (72 characters or fewer), a blank line, then a body explaining what changed
   and why. No "Generated with" or co-author trailers.
4. Make sure these pass locally:

   ```bash
   npm run lint
   npx tsc --noEmit
   npm run prebuild
   npm run build:checks
   ```

   and, if you touched the Worker:

   ```bash
   cd cloudflare/worker && npm test
   ```

   Maintainers merge to `dev` only through `npm run merge:dev`, which runs
   the same gates on the merge result.

5. Fill in the pull request template. Screenshots or a short screen recording
   for anything visual, in both LTR and RTL if the change touches layout.
6. CI runs the Frontend, Worker-only hosting, UI, Sweep, Worker and Native jobs on every pull request.
   Typecheck is advisory while `ignoreBuildErrors` is still on; do not treat
   a green run as proof that your types are clean.

Reviewers look for: the Arabic string, the token instead of a hex colour, the
primitive instead of new markup, an `aria-label` on the icon button, and a
comment explaining any non-obvious decision.


## Licence of contributions

Osler is licensed under the standard GNU Affero General Public License version
3 only (AGPL-3.0-only) in [`LICENSE`](../LICENSE). Commercial use and profit are
allowed under that licence. By submitting a contribution, you agree that it may
be distributed under AGPL-3.0-only. Do not submit code or content you do not
have the right to contribute on those terms. Preserve copyright, licence, and
attribution notices in files you modify. Copies already obtained under the
previous MIT licence retain their MIT rights. See
[`docs/licensing.md`](../docs/licensing.md). This section is not legal advice.
