# Deploy setup

What has to exist before a deploy can run, and where each piece lives. Two ways
to set it up: the admin app's Deploy page, or GitHub's own settings. The app
writes the same values to the same places, so either route leaves the repo in
the same state.

> This page is the **manual** deploy (`deploy.yml`: Pages + Worker, dispatched
> by hand). A **fork** that wants every push to its `main` to deploy its own
> Cloudflare instance follows [`fork-deploy.md`](fork-deploy.md)
> ([Arabic](fork-deploy.ar.md)) instead — same `production` environment,
> secret and variable names, plus `SITE_URL` doing the addressing. The fork
> workflow skips itself in this repository, so upstream deploys stay manual
> exactly as described below.

## What a deploy needs

| Setting | Scope | Where it lives |
| --- | --- | --- |
| `CLOUDFLARE_API_TOKEN` | secret | the `production` environment |
| `CF_ACCOUNT_ID` | variable | the `production` environment |
| `CF_PAGES_PROJECT` | variable | the `production` environment |
| `SITE_URL` | variable | the repository |
| `ALLOW_PRODUCTION_DEPLOY` | variable | the repository |

The environment is named `production` and is restricted to deployments from the
`main` branch. A job that does not declare that environment cannot read its
secret, so a workflow on another branch has no path to the Cloudflare token.

## The Cloudflare token

Create a custom token at <https://dash.cloudflare.com/profile/api-tokens> with
exactly these three permissions:

- Account, Workers Scripts, Edit
- Account, Cloudflare Pages, Edit
- Account, D1, Read

Nothing else. The deploy uploads a built site, publishes the Worker, and reads
the D1 databases to preflight pending migrations; it does not need D1 write,
R2, or zone-level access. If a later step needs a wider scope, widen the token
deliberately rather than starting broad.

## Variables

- `CF_ACCOUNT_ID` is the account id shown in the Cloudflare dashboard on the
  Workers and Pages overview.
- `CF_PAGES_PROJECT` is the Pages project the instance publishes to, for
  example `osler-mu61`. The Pages deploy step refuses to run without it.
- `SITE_URL` is the address the deploy reports and links to. It is empty in the
  repository on purpose: every instance has its own address.
- `ALLOW_PRODUCTION_DEPLOY` is the switch. `true` lets a deploy publish for
  real. Anything else makes every run a dry run, which builds and preflights
  but never reads the Cloudflare token and never publishes. Setting it to
  `false` is the one-click way to stop real deploys.

## First run order

1. Put the values above in place.
2. Push the branch that carries `.github/workflows/deploy.yml` to `main`. A
   workflow can only be dispatched once its file exists on the default branch.
3. From the admin app's Deploy page, press Dry run. It builds, runs the
   preflight and stops. Nothing is published.
4. When the dry run is green, press Deploy for real.

## From the admin app

Deploy page, the Deploy setup card. Each setting has its own Save button; the
app shows Set or Not set next to each one and never displays a saved value. The
values are written straight to GitHub and are not kept by the app.

The Cloudflare token is typed into the same card. The app seals it against the
production environment's public key, sends it to GitHub once, and drops it: it is
not written to disk, not logged, not echoed back, and not stored anywhere by the
app. The field clears itself the moment the request finishes. Only the fact that
the secret exists is ever read back.

## From GitHub's settings

- Secret: Settings, Environments, `production`, Environment secrets, Add secret.
- Environment variables: same screen, Environment variables, Add variable.
- Repository variables: Settings, Secrets and variables, Actions, Variables tab.

## Why the credential is not a repository secret

A repository secret is readable by any workflow on any branch, including one
opened from a fork's pull request in some configurations. An environment
restricted to `main` is not. The guard job in `deploy.yml` refuses a dispatch
that is not from `main`, and the deploy jobs declare the environment, so both
the workflow rule and the environment rule have to agree before the token is
read.

## Checking it without deploying

`scripts/deploy-guard.mjs` holds the branch and switch rules and has its own
tests (`npm run test:deploy-guard`, run first in the Admin app CI job). Deleting
the main-only check makes one of those tests fail, which is how the rule is
proved to still be load-bearing.

## What an update needs

`update.yml` ("Update from main") reads the upstream project and opens a pull
request in this repository. It needs no settings when the upstream is public:
the run reads it anonymously.

| Setting | Scope | When |
| --- | --- | --- |
| `UPSTREAM_TOKEN` | secret | only when the upstream repository is private |

`UPSTREAM_TOKEN` is a token with read access to the upstream project, not to
this repository. The run's own token belongs to this repository, so it cannot
read a private upstream. If the upstream is private and the secret is missing,
the run stops at the fetch and says so in the log; it merges nothing. Add it
under Settings, Secrets and variables, Actions, Secrets, New repository secret.

The workflow itself never merges: it opens a pull request, and CI on that pull
request is what says whether the instance still builds. Merging it is a
separate decision.
