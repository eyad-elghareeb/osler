---
name: osler-plugin-authoring
description: Create, validate, publish, install, update or debug an Osler plugin (declarative manifest + signed webhooks). Use for any plugin manifest/source/consent/webhook/content-read task; points at the canonical contract in docs/plugins.md.
---

# Osler plugin authoring

Step-by-step guide with per-surface templates:
[`docs/plugin-authoring.md`](../../docs/plugin-authoring.md). Canonical
contract: [`docs/plugins.md`](../../docs/plugins.md) — read it
first; it wins over this skill, and the Worker code
(`cloudflare/worker/src/plugin-platform.ts`, `plugins.ts`, `anki.ts`)
wins over both. Schemas: `plugins/_schema/manifest.schema.json`,
`plugins/_schema/index.schema.json`. Example:
`plugins/sample/` (README + receiver.mjs). Layout guide:
`plugins/README.md` — one folder per plugin in top-level `plugins/`,
folder root = installable package, official and community identical
(official manifests are the source of truth in `plugins/<name>/`; host
runtime in `plugins/_host/`, not a plugin).

## Rules that bite

- No plugin code runs in Osler. Declarative Tier 1 + webhook Tier 0 only;
  no JS/HTML/CSS/SVG/iframe/font/image URL/selector/template anywhere.
  Live surfaces: settings modal + pages, navigation page (≤1), search
  items (≤10), context menu (≤3; selection needs `ui.contextSelection` +
  per-send preview), contextual actions (≤3 per slot:
  `question.actions`/`ui.questionActions` only after the answer is
  revealed and never in timed/official exams,
  `flashcard.actions`/`ui.flashcardActions` only after flip,
  `lesson.toolbar`/`ui.lessonToolbar` in the article toolbar,
  `command.palette`/`ui.commandPalette` as global-search commands,
  `notes.actions`/`ui.notesActions` in the notes-editor menu (note id
  only, never title/body; the official drawing host widget in that
  slot needs no such consent),
  `video.toolbar`/`ui.videoToolbar` in the video player header
  (context `{videoRef, packUid}` authored ids only, never title or
  stream URL/source id),
  `plan.actions`/`ui.planActions` in the study-plan page header
  (no context — never plan counts, weak topics or exam pressure);
  context is ids only, link/event/progress confirm first),
  dashboard card (≤1, opt-in hidden), quiz theme
  (≤5, numeric OKLCH + layout enums, contrast-validated, never
  auto-applied), progress read (aggregate-first) and progress write
  (separate permission/checkbox, semantic ops only, audited/undoable,
  never correctness/exam). Do not promise declared-only surfaces:
  `export.content`, `import.content`, `notifications.send`,
  `ai.provider`; action slots `dashboard.widgets` / `navigation` /
  `admin.cohortTabs`;
  `content.published` / `user.registered` events; offline
  cache/queue/crdt; settings/data consumption by the maker (no token
  API, session-only routes, no MCP).
- Every label needs English **and** Arabic. External trust is forced to
  `community`; `osler.*` ids are reserved.
- Link actions, page link blocks and webhook hosts must be on declared
  `networkDomains` (+ `network.declared` permission).
- Duplicate action/page/setting ids, secret defaults, undeclared
  webhook-action events and non-`anki` exporters are refused.

## Workflow

```bash
npm run plugin:init -- my-plugin --id com.example.my-plugin --name "My plugin"
#   or one surface: --surface quiz-theme|search|context-menu|dashboard|navigation|progress|webhook|page|question|flashcard|article|command-palette|notes|video|plan
# edit manifest.json (EN+AR, real domains, minimal permissions)
node scripts/validate-plugin-manifest.mjs plugins/my-plugin/manifest.json
# local ZIP (manifest.json + README + LICENSE only, <=512 KiB):
npm run plugin:pack -- plugins/my-plugin --zip my-plugin.zip
# or GitHub source with updates:
npm run plugin:pack -- plugins/my-plugin \
  --manifest-url https://raw.githubusercontent.com/YOU/REPO/main/manifest.json
# student drops the ZIP (review opens, never auto-installs) or adds the
# raw index URL in Settings -> Plugins
```

Re-pack after every manifest edit (sha256 = exact bytes) and bump
`version`; same-version changes/downgrades and any security-relevant
diff park for student approval. Local installs never auto-update
(update = drop a newer file, carry-over diff consent every time) and
show honest provenance (`Local file: name.zip`, community).

## Verify before claiming done

Validator green on manifest+index; receiver verifies HMAC over
`<timestamp>.<rawBody>` (constant-time, stale-timestamp rejection);
consent card matches the manifest (permissions/domains/license/source/
surfaces, progress-write checkbox); every declared surface checked as a
student (search, context menu, dashboard settings, navigation, quiz
settings, revealed question, flipped flashcard, article toolbar,
search command, settings modal toggles); test webhook + action deliver;
update parks or applies as documented in
`docs/plugins.md` §Source index. Never touch `main`/production or the
live student instance for plugin testing — local/TEST only.
