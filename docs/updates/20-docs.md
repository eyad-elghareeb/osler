# Documentation

Documentation changed as much as code in this range: new pages for new systems,
rewrites where the old text was wrong, and two renames.

## New pages

| Page | Why it exists |
| --- | --- |
| `docs/ai-gateway.md` | The AI layer: the worker, the funding rule, the caps, the catalogue |
| `docs/cohort-tenancy.md` | Cohorts: host resolution, storage prefixes, credential claims, origins |
| `docs/content-pipeline.md` | The dry run's two rules, batch publish, what undo refuses |
| `docs/cram-mode.md` | What a row contains, the rules the list is built on, the keyboard |
| `docs/e2e.md` | How to run the suite, and where it cannot boot its own server |
| `docs/instance-backup-and-restore.md` | Replaces the drill page; what a backup holds, what the rehearsal proves |
| `docs/instance-health.md` | How to read a live instance's health |
| `docs/invite-only-mode.md` | The mode, the keys, the request queue, `requireEmail` |
| `plugins/urworld/NBME-SKIN.md` | What the skin does, the deliberate deviations, the font substitution |
| `docs/pdf-engine.md` | Which parser runs on an import (Worker `unpdf` first, the hand-written browser reader as fallback) and what happens when it fails |
| `docs/plan-limits.md` | Every knob `worker.paidPlan` moves, both columns, and why the numbers |
| `docs/privacy-policy.ar.md` | The Arabic policy |
| `docs/worker-only-hosting.md` | Serving the static export from the Worker |

The native app carries its own set under `native-instance-manager/`: `AGENTS.md`,
`CRATE-SPLIT.md`, `LAYOUT-RTL.md`, `NOT-WIRED.md`, `PARITY.md`, `RELEASE-NOTES.md`,
`REUSE-AND-ARABIC.md`, `STATE.md`, `TAURI-RETIREMENT.md`, `VISUAL-PARITY.md`.

## Rewritten or substantially corrected

- **`docs/tauri-admin.md` became `docs/desktop-app.md`**: the Tauri app is gone, and
  the page is a mapping table from the old paths to the native ones plus a pointer to
  `osler-core`. The rename is deliberate: the page is about the app, not the
  framework it used to be built with. `docs/cli.md` says where the `osler` command ships and why
  it is a separate executable. `README` and `SELF-HOSTING.md` stop describing a Tauri
  install flow, and SELF-HOSTING §5 describes the native screens instead of the HTML
  views and the `cargo tauri` commands.
- **`docs/privacy-policy.md`**: the AI section was rewritten for the gateway and
  per-student keys, and transmission was separated from storage (see
  [`05-ai.md`](./05-ai.md)). The Gemini screen is renamed to what it is.
- **`docs/environment.md`**: every new config key, the origin rule as the code
  implements it, and the email provider's precedence.
- **`docs/security.md`**, **`docs/api-reference.md`**, **`docs/mcp.md`**,
  **`docs/deployment.md`**, **`docs/hosting.md`**, **`docs/cloudflare-backend.md`**,
  **`docs/cloudflare-adoption.md`**, **`docs/admin-guide.md`**,
  **`docs/routing-migration-plan.md`** *(since removed in the wave-6 cleanup;
  current routing is in `docs/cloudflare-static-worker.md` and `docs/security.md`)*:
  updated for the new routes, keys, gates and flows.
- **`1cfc609b`** rewrote every statement about the origin rule in the docs to
  describe the rule the code uses, because several had drifted from it.

## Corrections, where the documentation was actively harmful

- **The restore runbook exported production users** into a second live database and
  called a `COUNT(*)` match proof (`7e8be97c`). It is rewritten, and the rehearsal
  script is renamed and rebuilt around four checks that fail differently.
- **Four runbooks told admins to take a backup that cannot run** (`3dc12ce0`),
  because `wrangler d1 export` refuses this schema.
- **Troubleshooting told operators to drop the audit table** (`d002e977`).
- **The rehearsal said "no network"** where it meant "wrangler is not installed"
  (`f21b1484`).
- **`.github/workflows/RELEASING.md`** gained a section on what a green install
  rehearsal does and does not prove (`52195e62`). It is also the file the removal
  had to rewrite, because it still sent readers to `tauri-admin/` paths that no
  longer exist and described the installers and portable jobs as what builds a
  release.

## The content-authoring guide

`fede03ba`, `fe8b6ec5`

The guide the authoring agents themselves read — `docs/skills/osler-content-authoring.md`
and `skills/osler-content-authoring/SKILL.md`, with `docs/README.md`'s index row —
gained the question-quality rules, then the markdown, figure and explanation rules.
It is docs only: no code, and it landed on dev by rebase because dev had moved
twice since the branch was cut. A section that lives only on a branch changes
nothing for anyone writing questions, which is why it went to dev rather than
waiting.

## The audit records are marked as records

`5ffdc77f`, `e0bbd27a`

Removing the Tauri app left five files that describe it, and a reader in a month
has to know in the first line whether they are reading a guide or evidence. Each
now opens with a Historical banner and a link to `docs/desktop-app.md`:
`native-instance-manager/TAURI-RETIREMENT.md`, `PARITY.md`, `VISUAL-PARITY.md`,
`CRATE-SPLIT.md` and `NOT-WIRED.md`. Their content is untouched. The study-tracker
patch note and two worker comments that named `tauri-admin/src/manifest.rs` got the
same one-line treatment.

`docs/README.md` no longer mentions `tauri-admin` at all: its two rows point at
`desktop-app.md`, and the quick-start row that linked `../tauri-admin/README.md` is
gone. `RELEASING.md` describes this tree: the version in
`native-instance-manager/Cargo.toml`, the checks before a tag, and the one job that
builds and publishes.

The build chain was repointed in the same pass: the two audits that only read the
deleted frontend are gone, `i18n:check` now runs `audit:i18n`,
`test:i18n-structure` and `test:i18n-languages`, and `prebuild` no longer calls a
missing script (it did, and `next build` died on it). Seven `osler-core` comments
that said `tauri-admin` held the copy to keep identical are past tense now.

## The one file still describing the old world

`native-instance-manager/STATE.md` was not rewritten. It still presents the in-place
transition as the gate, and the transition was deleted with the app, so its evidence
table describes a path that no longer exists. It is worth reading as history and not
as instructions; see [`21-what-is-not-proven.md`](./21-what-is-not-proven.md).
