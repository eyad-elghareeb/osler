# Osler documentation

English · [العربية](README-ar.md) *(translation in progress)*

This folder is the canonical catalog of Osler detail pages. The root
[README](../README.md) is deliberately short; start with the guide for your
role below, then use the full index — every document in `docs/` is accounted
for in it.

> **Source repository:** <https://github.com/eyad-elghareeb/osler> ·
> **License:** AGPL-3.0-only (see [`licensing.md`](licensing.md); copies
> obtained under the previous MIT licence keep their MIT rights)

## Getting started

| If you want to… | Read this first |
| --- | --- |
| Start a full instance from zero, step by step | [`SELF-HOSTING.md`](SELF-HOSTING.md) ([Arabic](SELF-HOSTING.ar.md)) |
| Fork and deploy to your own Cloudflare by pushing `main` | [`fork-deploy.md`](fork-deploy.md) ([Arabic](fork-deploy.ar.md)) |
| Hand an agent the task of setting up an instance | [`agent-setup.md`](agent-setup.md) |
| Run any operational job from a terminal or an agent | [`agent-operations.md`](agent-operations.md) |
| Understand free-tier limits and D1 cost traps | [`hosting-costs.md`](hosting-costs.md) |
| Get the full capability / tech-stack overview | [`overview.md`](overview.md) |
| See screenshots / showcase assets | [`assets/README.md`](assets/README.md) |
| Use the admin panel | [`admin-guide.md`](admin-guide.md) |
| Integrate against the Worker API | [`api-reference.md`](api-reference.md) |
| Make your own plugin, step by step (templates per surface, local ZIP or GitHub) | [`plugin-authoring.md`](plugin-authoring.md) |
| Plugin contract: permissions, surfaces, consent, API, webhooks | [`plugins.md`](plugins.md) ([Arabic summary](plugins.ar.md)) |

## Agent skills

Reusable agent playbooks live in [`../skills/`](../skills/) — one
`SKILL.md` per topic (rounds, deploy, content import, cohorts, PDF ink, AI
providers, D1 efficiency, browser QC, fork updates, content authoring,
plugin authoring).
Skills point at the canonical docs below; the docs win on conflict.

## Document index


### Start here — operators & agents

| Document | Description |
| --- | --- |
| [`overview.md`](overview.md) | Capability / tech-stack overview and repository layout. |
| [`agent-setup.md`](agent-setup.md) | Prompt-ready checklist for handing an agent an instance setup. |
| [`cloudflare-full-setup-agent.md`](cloudflare-full-setup-agent.md) | End-to-end Cloudflare setup runbook for an agent with computer use. |
| [`agent-operations.md`](agent-operations.md) | Every operational job, its `osler` CLI command, safety default and verification. |
| [`cli.md`](cli.md) | The desktop app's `osler` command: deploy/migrate/update/status. |
| [`deploy-setup.md`](deploy-setup.md) | Deploy setup. |
| [`hosting.md`](hosting.md) | All hosting options, custom domains, post-deploy verification, upgrades. |
| [`hosting-costs.md`](hosting-costs.md) | Free-vs-paid limits, DAU sizing, D1 anti-patterns, search/cache discipline. |
| [`deployment.md`](deployment.md) | Per-host deployment runbooks, CI/CD, rollback. |
| [`worker-only-hosting.md`](worker-only-hosting.md) | Worker-only hosting (frontend and API on one Worker). |
| [`cloudflare-static-worker.md`](cloudflare-static-worker.md) | Static-export plus Worker architecture and free-tier constraints. |
| [`cloudflare-adoption.md`](cloudflare-adoption.md) | Cloudflare adoption notes. |
| [`cloudflare-backend.md`](cloudflare-backend.md) | Worker backend, Google Sign-In, env vars, sync behavior. |
| [`cloudflare-analytics.md`](cloudflare-analytics.md) | Live quota panel, internal write caps, D1 sharding. |
| [`environment.md`](environment.md) | Every env var and `osler.config.json` key, precedence, cheat sheets. |
| [`feature-flags.md`](feature-flags.md) | Every feature flag: purpose, values, default, who controls it. |
| [`instance-health.md`](instance-health.md) | Checking a live instance. |
| [`instance-backup-and-restore.md`](instance-backup-and-restore.md) | Backing up an instance, restoring it, rehearsing both safely. |
| [`local-instance-trial.md`](local-instance-trial.md) | Disposable-instance trial run locally; what local proof cannot claim. |
| [`troubleshooting.md`](troubleshooting.md) | Symptom → cause → fix across build, deploy, auth, sync, PWA, content. |

### Forks, licensing & releases

| Document | Description |
| --- | --- |
| [`forking.md`](forking.md) | Fork workflow, white-labelling, staying in sync, contributing back. |
| [`fork-deploy.md`](fork-deploy.md) | Push-to-deploy a fork to its own Cloudflare account. Arabic: [fork-deploy.ar.md](fork-deploy.ar.md). |
| [`licensing.md`](licensing.md) | AGPL-3.0-only licensing, commercial use, prior MIT copies. |
| [`release-signing.md`](release-signing.md) | Release signing. |
| [`release-summary.md`](release-summary.md) | Release summary. |
| [`repo-settings.md`](repo-settings.md) | Repository settings. |
| [`contributing.md`](contributing.md) | Dev setup, conventions, i18n rule, git workflow, releasing. |

### Product systems

| Document | Description |
| --- | --- |
| [`architecture.md`](architecture.md) | System architecture: components, content/qid, auth/sync, exams, security boundaries. |
| [`recent-systems.md`](recent-systems.md) | Map of the recent dev systems and what is still unproven. |
| [`cohort-tenancy.md`](cohort-tenancy.md) | Cohorts: checklist membership, active cohort, per-cohort progress. |
| [`cohort-native-schema.md`](cohort-native-schema.md) | The cohort-native instance schema. |
| [`invite-only-mode.md`](invite-only-mode.md) | Invite-only mode. |
| [`paid-access.md`](paid-access.md) | Paid access: the security design. |
| [`plan-limits.md`](plan-limits.md) | The plan flag: what `worker.paidPlan` changes. |
| [`push-notifications.md`](push-notifications.md) | Push notifications: events, preferences, delivery. |
| [`plugin-authoring.md`](plugin-authoring.md) | Make a plugin yourself: scaffold (`plugin:init`, per-surface templates), validate, pack a local ZIP (`plugin:pack --zip`) or publish a GitHub source, test like a student. |
| [`plugins.md`](plugins.md) | Plugin contract: capability matrix (live vs declared-only), surfaces (search/context menu/dashboard/navigation/quiz theme/progress), local ZIP install, manifest/index schemas, consent/updates, runtime API, webhooks. Arabic: [plugins.ar.md](plugins.ar.md). Example: [../plugins/sample/](../plugins/sample/README.md). |
| [`plugins/anki/ANKI.md`](../plugins/anki/ANKI.md) | Anki export (official `osler.anki` plugin): paths, limits, .apkg/AnkiConnect. |
| [`cram-mode.md`](cram-mode.md) | Cram mode. |
| [`plugins/urworld/NBME-SKIN.md`](../plugins/urworld/NBME-SKIN.md) | NBME skin. |
| [`numerals.md`](numerals.md) | Numerals: Western digits everywhere. |
| [`arabic-design.md`](arabic-design.md) | Arabic design in Osler (WWDC22 principles applied). |
| [`design-library-roadmap.md`](design-library-roadmap.md) | Bringing curated components in without fragmenting the design system. |
| [`onboarding-first-paint.md`](onboarding-first-paint.md) | First paint on the onboarding path (plan note). |
| [`desktop-app.md`](desktop-app.md) | The desktop app: what replaced the Tauri one. |
| [`rust-wasm-candidates.md`](rust-wasm-candidates.md) | Deferred Rust/WASM decision record and measurement gates. |
| [`guard-shapes.md`](guard-shapes.md) | What each guard reads: structure, text, or neither. |

### Content & question banks

| Document | Description |
| --- | --- |
| [`content-pipeline.md`](content-pipeline.md) | The content pipeline. |
| [`demo-content.md`](demo-content.md) | Bundled demo packs and the qid/manifest/validation rules. |
| [`bundle-backfill.md`](bundle-backfill.md) | Backfilling a bank from a bundle file. |
| [`bulk-ops-runbook.md`](bulk-ops-runbook.md) | Guard rails for backfill, adopt, GC and bucket-wide operations. |
| [`rclone-direct-upload.md`](rclone-direct-upload.md) | Bulk R2 upload loops and free-vs-paid op budgets. |
| [`plan-upload-manifest-conversion-chapters.md`](plan-upload-manifest-conversion-chapters.md) | Upload/publish readiness, manifest conversion and chapters plan. |
| [`mcp.md`](mcp.md) | MCP server scopes, client setup, tool catalog, content standards. |

### PDF reader & ink

| Document | Description |
| --- | --- |
| [`pdf-reader.md`](pdf-reader.md) | The PDF reader: toolbar, ink tools, smart inking. |
| [`pdf-engine.md`](pdf-engine.md) | Reading PDFs: which parser runs, and what happens when it fails. |

### AI & voice

| Document | Description |
| --- | --- |
| [`ai-gateway.md`](ai-gateway.md) | The AI layer: providers, routing, budgets. |
| [`decisions-grading.md`](decisions-grading.md) | Gemini Decisions essay grading: credential handling, fallback rules. |
| [`gemini-decision-audit.md`](gemini-decision-audit.md) | Gemini Decision 2: where it belongs, and the first slice. |
| [`voice-provider-seam.md`](voice-provider-seam.md) | Voice providers: the seam the AI router does not have yet. |

### Admin, API & security

| Document | Description |
| --- | --- |
| [`admin-guide.md`](admin-guide.md) | Every admin page, common workflows, D1 SQL cheatsheet. |
| [`api-reference.md`](api-reference.md) | Full HTTP API reference for the Worker. |
| [`security.md`](security.md) | Threat model, auth, RBAC, headers, rate limiting, known limitations. |

### Testing

| Document | Description |
| --- | --- |
| [`e2e.md`](e2e.md) | End-to-end flows. |
| [`e2e-known-reds.md`](e2e-known-reds.md) | Known reds in the UI suite. |

### Legal

| Document | Description |
| --- | --- |
| [`privacy-policy.md`](privacy-policy.md) | Data handling, analytics, third-party integrations. Arabic: [privacy-policy.ar.md](privacy-policy.ar.md). |
| [`terms-of-service.md`](terms-of-service.md) | Terms of use. |

### Assets, showcase & archive

| Document | Description |
| --- | --- |
| [`assets/README.md`](assets/README.md) | Screenshot/showcase asset conventions and naming. |
| [`MIDTERM-UPDATE.md`](MIDTERM-UPDATE.md) | Midterm update notes; social assets live in [social/midterm-update/](social/midterm-update/README.md). |
| [`updates/README.md`](updates/README.md) | **Archive:** fixed historical record of one `main`→`dev` range, not current docs. |
| [`skills/osler-content-authoring.md`](skills/osler-content-authoring.md) | Docs mirror of the content-authoring skill (update both copies). |
| [`cohort-native-schema/decisions.md`](cohort-native-schema/decisions.md) | Cohort-native schema: open decisions. |

## Related files outside `docs/`

| File | Purpose |
| --- | --- |
| [`../README.md`](../README.md) | Short project introduction and entry points. |
| [`README-ar.md`](README-ar.md) | Arabic README. |
| [`SELF-HOSTING.md`](SELF-HOSTING.md) | Canonical A-to-Z instance guide. |
| [`SELF-HOSTING.ar.md`](SELF-HOSTING.ar.md) | Arabic setup guide. |
| [`../AGENTS.md`](../AGENTS.md) | Architecture & conventions for AI agents and contributors. |
| [`../.github/CONTRIBUTING.md`](../.github/CONTRIBUTING.md) | How to contribute. |
| [`../.github/SECURITY.md`](../.github/SECURITY.md) | Vulnerability disclosure policy. |
| [`CHANGELOG.md`](CHANGELOG.md) | Release notes. |
| [`../LICENSE`](../LICENSE) | AGPL-3.0-only license. |
| [`NOTICE.md`](NOTICE.md) | Attribution and licence notices. |
| [`repository-layout.md`](repository-layout.md) | Why the root holds only README, LICENSE, and technical files. |
| [`../skills/`](../skills/) | Agent skills (see above). |
| [`../public/assets/`](../public/assets/) | App icons and social images shipped with the app. |
| [`../public/press-kit/`](../public/press-kit/) | Press-kit assets. |
| [`../cloudflare/worker/README.md`](../cloudflare/worker/README.md) | Worker-specific deployment summary. |
| [`../native-instance-manager/STATE.md`](../native-instance-manager/STATE.md) | What the desktop app has proven, and what it has not. |

## Quick links to common tasks

- **Deploy to Cloudflare**: [`hosting.md`](hosting.md) · [`fork-deploy.md`](fork-deploy.md)
- **Configure Google Sign-In**: [`cloudflare-backend.md`](cloudflare-backend.md)
- **Promote the first admin / reset a password**: [`admin-guide.md`](admin-guide.md)
- **Back up and restore**: [`instance-backup-and-restore.md`](instance-backup-and-restore.md)
- **Upgrade your instance / fork**: [`hosting.md`](hosting.md) · [`forking.md`](forking.md)
- **Find an environment variable**: [`environment.md`](environment.md)
- **Report a security vulnerability**: [`../.github/SECURITY.md`](../.github/SECURITY.md)

