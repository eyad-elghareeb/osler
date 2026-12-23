# Repository settings

The GitHub settings Osler expects, documented so they can be re-applied or
audited from the web UI (Settings → Branches / Rulesets / General / Actions).
These are maintainer settings; contributors do not need them.

## Protect `main`

`main` is the released line. It only moves by maintainer release, never by
direct push.

- Require a pull request before merging, with at least 1 approving review.
- Require status checks to pass before merging, using the CI jobs:
  `Frontend: lint, typecheck, build`, `Worker: tests`,
  `UI: every screen`, and `Sweep` (select the exact check names GitHub
  lists for the current workflow).
- Require branches to be up to date before merging.
- Block force pushes.
- Restrict deletions.
- Do not allow bypassing the above, including for administrators, except
  during a documented release.

`dev` is the integration trunk and is intentionally not protected the same
way: work lands there through `npm run merge:dev` gates and pull requests
targeting `dev`.

## General

- Issues enabled; Discussions optional.
- Pull requests: allow merge commits and squash merging.
- Automatically delete head branches after a pull request is merged.

## Actions

- Fork pull request workflows require approval for first-time contributors
  (the strictest option that does not block the maintainer), so untrusted
  code never runs CI with repository context unreviewed.

## Labels

Keep the default label set plus:

| Label | Use |
| --- | --- |
| `bug` | Something is broken |
| `enhancement` | New feature or improvement |
| `good first issue` | Scoped, mentored starter work |
| `help wanted` | Maintainer welcomes outside help |
| `i18n` | Arabic/English translation work |
| `a11y` | Accessibility |
| `security` | Security-adjacent; see `SECURITY.md` before filing publicly |
| `content` | Question banks and study content |
| `native` | Instance Manager / Rust |
| `worker` | Cloudflare Worker backend |
