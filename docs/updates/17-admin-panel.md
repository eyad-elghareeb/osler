# The admin panel

Commits are named per item. The new screens each have their own area file; this one
covers the panel itself: what was added, the failure-state pass, the destructive
action guards, and the Arabic work.

## New screens

| Screen | Where | Area file |
| --- | --- | --- |
| Access (invites, request queue, dry run) | Workspace | [`08-access-and-invites.md`](./08-access-and-invites.md) |
| Pipeline (dry run, batch publish, undo) | Content | [`12-content-pipeline.md`](./12-content-pipeline.md) |
| Question banks and the question editor | Content | [`10-question-banks.md`](./10-question-banks.md) |
| Question-bank analysis | Content | [`11-qbank-analysis.md`](./11-qbank-analysis.md) |
| Health | Admin | [`15-hosting-and-upgrades.md`](./15-hosting-and-upgrades.md) |
| Instance (version, upgrade history, content backup) | Admin | [`15-hosting-and-upgrades.md`](./15-hosting-and-upgrades.md) |
| Cloudflare plan switch | Settings | below |
| AI provider settings, caps, usage chart | Settings | [`05-ai.md`](./05-ai.md) |
| The assistant window | Floating over the layout | [`05-ai.md`](./05-ai.md) |
| The console | Admin | below |

**The plan switch** (`de150fe6`, `94d3fc60`). Nothing wrote `worker.paidPlan`
before: the Tauri Configure editor edits the local site config, which the Worker
never reads, and the web panel only wrote `contentOrder`. An operator on a paid
account had no way to say so short of hand-editing the config object. The card
reads the instance config, flips the flag and writes the whole document back (the
endpoint replaces, so sending only `worker` would drop the site config). It states
what changes, that nothing ever narrows, and that it applies within a minute with no
redeploy. Only a super admin is offered it, because it answers 403 for anyone else.

**The console** (`60253105`). It reads the instance address from
`public/osler.config.json` `site.url`, falls back to the one remembered on this
machine, and every section link opens its own path. An empty address is refused in
the same words the Tauri view used.

## The failed-load pass

A long series of fixes with one rule: a screen that cannot tell "nothing here" from
"I could not find out" must not say "nothing here". The worst of them were on the
screens that decide whether content ships:

- **review queue** (`91fc3f16`): the failed flag was set by the loader and never
  read, so an unreachable Worker rendered "Nothing to review: all clear."
- **exams admin**, **grading**, **scores panel**, **analytics dashboard**: a failed
  load showed an empty table, "nothing to grade", a skeleton that spanned forever,
  and per-panel "no data".
- **five more screens** (`91fc3f16` follow-ups, `c01d3ec7`): the shared
  `LoadFailedState` with a retry that re-runs the same loader, and the analytics one
  gates each panel per section so a single failed section fails alone.
- **the pipeline history** (`6e442d0c`), **the access panel** (`7421920a`), **the
  API token list** (`f3537c73`), **the instance AI panel** (`e2fe8021`), **the
  instance panel** (`ef8ef525`), **the AI keys panel** (`25f400a1`), **the command
  palette's user search** (`2d617b64`), **the exam form's pack picker**
  (`c481f6da`), **verify-prefix's adopted count** (`7c8b72f0`, now `null` and
  rendered as an em dash), and **the sessions pane** (`9bb1bfc4`).

`scripts/test-load-error-states.mjs` is the guard: it asserts, from the source, that
each failure branch sits ahead of its empty state, that each retry calls the loader
and not a flag reset, and that both dictionary keys exist. Several commits record
that the guard was proven to fail against the old code before it was accepted.

## Destructive actions

`af381286`, `4200d9d4`, `8e62fe60`, `fca6d50b`, `e1ac1d20`, `4fdcc89e`

A second click on a confirm that had already worked came back 404 and showed "failed
to delete user" over a delete that worked. Each of the five destructive flows now
has an in-flight state, an early return for a click that lands before React
re-renders, and a disabled control. Success toasts report the outcome instead of
repeating the button's label. `audit:admin-destructive` is table-driven over the
flows and wired into the build: five when it landed, six once the API-token revoke
joined it.

Two related fixes are about claims rather than clicks: deleting a published item now
says when students still see it, because the category manifest rebuild was
fire-and-forget and its failure went to `console.warn`; and adopting a file no longer
navigates away when the push of the editor body failed.

## Arabic and direction

The admin panel is where most of the RTL work landed, and the pattern repeats: a
value that states a fact gets its own direction.

- Versions, migration names, run ids, dates and money are `dir="ltr"` with
  `unicode-bidi: isolate`, because `1.1.0-rc.2` otherwise renders as `rc.2-1.1.0`
  and `$0.500` as `500$`.
- JSON in the assistant's argument card is LTR whatever the page direction, with the
  labels around it in Arabic.
- Run ids show their tail, not their head, because every run id starts with `run_`.
- Sizes go up to GB, and dates use one format and one numeral system whatever the
  browser's locale.
- The copy button sits in a gutter rather than over the command: a single
  unbreakable line paints across its own padding, so `npx wrangler r2 bucket create
  osler-co` showed a stray `r` after the button.
- Admin strings that arrived from the Worker as English prose are now codes
  translated in the panel (the invite dry run and the pipeline reasons were the two
  that shipped English inside Arabic screens and were fixed).

## The sidebar and the shell

The version in the sidebar footer now comes from the crate rather than the literal
`"v0.1.0"`, the repository row is back above it, and the footer mirrors in Arabic.
Toasts size themselves to their sentence, because a label in a right-to-left column
spans the width it is handed and stretched the pill across the bottom of the screen.
