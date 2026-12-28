---
name: osler-rounds
description: Run an Osler hardening/review round — branch, implement, verify in the running app, PR into dev, merge via npm run merge:dev. Use for any code change round in this repo.
---

# Osler rounds

Canonical: `AGENTS.md`, `docs/contributing.md`, `docs/recent-systems.md`.
Docs win on conflict with this skill.

## Workflow

1. Branch from current `dev`, one logical change per branch/commit.
   Never commit to `main`; `main` is the released line.
2. Read the relevant files completely before editing. Reuse existing
   primitives (`@/components/ui/*`, `cn()`, `storage`, `cloud`) — no new
   pattern when the codebase has one, no dead code, no TODOs.
3. Every new English UI string ships with its Arabic translation in the
   same commit (`en.ts`/`ar.ts`, admin splits for admin keys).
4. Prove the bug/fix with a test first where a harness exists
   (`scripts/test-*.mjs`, worker `__tests__/`); add the regression test
   to the matching `package.json` script chain if the area has one.
5. Verify in the running app for anything visual/interactive — see
   `skills/osler-browser-qc`. A green unit suite does not prove a
   gesture works.
6. PR into `dev` with a proper body: what changed, why, how verified,
   migrations/flags touched. No placeholder bodies.
7. Merge only via `npm run merge:dev -- <branch>` (add
   `--allow-delete <path>` per intentional deletion). It refuses stale
   bases, runs gates on the merge result, and restores `dev` on failure.
   Never bypass it with a raw `git merge`.
8. Check CI on the merged `dev` head; a red `dev` is the next round's
   first job, not background noise.

## Pitfalls

- Parallel branches touching the same files: rebase onto latest `dev`
  before opening/merging, and re-run the affected tests after rebase.
- Migration numbers: whichever branch lands second renumbers.
- Do not deploy as part of a round unless asked — see
  `skills/osler-deploy-test`.
