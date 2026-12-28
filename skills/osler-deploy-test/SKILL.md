---
name: osler-deploy-test
description: Deploy Osler to a disposable/test instance you own and verify it — migrations order, manual deploy, post-deploy check. Generic instance procedure; no production deploys without explicit owner approval.
---

# Deploy to a test instance

Canonical: `SELF-HOSTING.md`, `docs/hosting.md`, `docs/deployment.md`,
`docs/agent-operations.md`, `docs/local-instance-trial.md`.

## Rules

- Deploy only to an instance you own and are authorised to change.
  A production instance with real students is never a test target;
  production deploys/releases need explicit owner approval.
- Deploys are manual and verified, never assumed: a green deploy log
  does not prove the new build serves. Verify before announcing.
- Secrets (API tokens, passwords, VAPID keys) live in the platform's
  secret store / Worker secrets — never in the repo, docs, or chat.

## Procedure

1. Pin the exact commit being deployed; record it before starting.
2. Apply pending D1 migrations **before** the Worker that needs them,
   in numbered order, per database (core, exams, shards as applicable).
   Check what is pending first; do not re-run heavy rebuild migrations
   against a full database (see `skills/osler-d1-efficiency`).
3. Build the frontend and deploy frontend + Worker as one unit where
   the instance is Worker-only (`docs/worker-only-hosting.md`); a
   mismatched pair serves a broken app that still returns 200.
4. Run `npm run check:post-deploy` against the instance and confirm:
   page renders as HTML (not a download / not local mode), cloud mode
   is connected to the backend, an admin sees real content counts
   (not zero), and the served build commit matches the pinned commit.
5. Exercise the specific new thing you deployed, in a browser, as a
   student and as an admin. If it does not work, say so with the
   proven cause — do not announce "deployed" on a green check alone.
6. Note that clients may need a hard refresh to drop the old service
   worker before judging a change missing.

## Local proof first

`docs/local-instance-trial.md` proves migrations-from-zero and upgrade
paths locally. Run it before a first deploy of migration-heavy work.
