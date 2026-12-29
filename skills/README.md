# Osler agent skills

Concise, reusable playbooks for agents working on Osler. Each skill
points at the canonical docs/scripts; on conflict the docs and
`AGENTS.md` win. No skill contains secrets or instance-specific
credentials — deployment skills describe the generic procedure for an
instance you own.

| Skill | Use it for |
| --- | --- |
| [`osler-rounds`](osler-rounds/SKILL.md) | Any code-change round: branch → verify → PR → `merge:dev` |
| [`osler-deploy-test`](osler-deploy-test/SKILL.md) | Deploying to a disposable/test instance and verifying it |
| [`osler-content-authoring`](osler-content-authoring/SKILL.md) | Content pack schemas, authoring rules, MCP workflows |
| [`osler-content-import`](osler-content-import/SKILL.md) | Import, backfill, manifests and bulk content operations |
| [`osler-cohort-isolation`](osler-cohort-isolation/SKILL.md) | Cohorts, semesters, permissions and isolation proof |
| [`osler-pdf-ink`](osler-pdf-ink/SKILL.md) | PDF reader, ink tools and Smart Inking |
| [`osler-ai-providers`](osler-ai-providers/SKILL.md) | AI providers, per-feature models, Decisions grading |
| [`osler-d1-efficiency`](osler-d1-efficiency/SKILL.md) | D1 rows read/written, caching, caps and ledgers |
| [`osler-browser-qc`](osler-browser-qc/SKILL.md) | Browser QC, gesture checks and screenshots |
| [`osler-fork-update`](osler-fork-update/SKILL.md) | Updating a fork / self-hosted instance safely |
| [`osler-plugin-authoring`](osler-plugin-authoring/SKILL.md) | Creating/publishing/installing/debugging declarative plugins + webhooks |
