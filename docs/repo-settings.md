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
| `needs-triage` | New issue a maintainer has not triaged yet (applied by the templates) |
| `planned` | Accepted work that is planned but not started |
| `deferred` | Known work intentionally postponed; the reason lives on the issue |
| `area: admin` | Admin panel and instance management |
| `area: calculator` | Scientific calculator plugin |
| `area: docs` | Documentation and contributor guidance |
| `area: performance` | Performance, capacity, and resource use |
| `area: accessibility` | Accessibility and inclusive interaction |
| `area: i18n-rtl` | Arabic translation and RTL layout |
| `area: plugins` | Plugin platform or an official plugin |
| `area: qbank` | Question bank and quiz player |

Issues are the backlog: planned features and bugs not fixed immediately are
filed as issues (see `.github/CONTRIBUTING.md`), labelled `planned` or
`deferred` with an `area: …` label, plus `help wanted` / `good first issue`
when a contributor could pick the work up. There is deliberately no public
`security` label workflow: vulnerabilities follow `SECURITY.md`, never a
public issue.
