# Plugins — one folder per plugin, one structure for everyone

Every plugin — official (first-party) or community (third-party) — is
**one folder here, and the folder root is the installable package**.
The same structure, the same manifest, the same surfaces, the same
permissions, the same validator, the same consent/install flow. There
is no separate "official plugin format".

```
plugins/
  README.md            this guide
  _schema/             manifest.schema.json + index.schema.json
  _host/               the host runtime (NOT a plugin — see below)
  anki/                official: osler.anki
  webhooks/            official: osler.webhooks
  pomodoro/            official: osler.pomodoro
  excalidraw/          official: osler.excalidraw
  calculator/          official: osler.calculator
  urworld/             official: osler.urworld (default-installed player, incl. NBME theme)
  study-tracker/       official: osler.study-tracker (default-installed)
  notion-library/      official: osler.notion-library (off by default)
  google-translate/    official: osler.google-translate (off by default)
  voice-dictation/     official: osler.voice-dictation (off by default)
  spotlight/           official: osler.spotlight (off by default)
  upsilon/             official: osler.upsilon (off by default, official NumWorks embed)
  my-content/          official: osler.my-content (off by default, local-only own questions/articles)
  sample/              copyable community example (every surface)
  <your-plugin>/       yours: `npm run plugin:init -- <your-plugin>`
```

## The boundary rule: everything plugin-specific lives in the folder

All of a plugin's code **and page shape/UI** — components, routes'
gates, styles, tests (`tests/`), build/copy scripts (`scripts/`),
assets, docs, its server-API client shapes, and its uninstall-purge
declaration (`src/purge.ts`) — live inside `plugins/<name>/` only.
Core (`src/`, `scripts/`, `cloudflare/`, `docs/`, `public/`) and the
host runtime (`plugins/_host/`) hold only the universal
connection/base: mounting a surface, checking install state, the
declarative manifest system, and connection registries
(`_host/official-pages.tsx`, `_host/lazy-surfaces.tsx`,
`_host/local-purge.ts`).

`npm run audit:plugin-boundaries` (in the prebuild chain) enforces
this: any tracked file outside a plugin's folder that mentions the
plugin must be recorded in
`scripts/plugin-boundaries-allowlist.json` with a documented
exception category (host-connection, i18n-dictionary, worker-backend,
route-shell, docs-catalog, host-test, host-tooling, …) and a
hit-count ratchet that may only shrink. New plugin code goes in the
folder, never in core with a raised count. The category definitions
live in `scripts/audit-plugin-boundaries.mjs`.

## The package (identical for official and community)

A plugin folder's root is exactly what the drag-and-drop ZIP carries
(`plugins/_host/local-package.ts` is the allowlist):

```
<plugin>/
  manifest.json   required — the whole declarative plugin
  README.md       shown to the student at consent (review-only)
  LICENSE         optional (review-only)
  index.json      optional — GitHub-raw source index, not in the ZIP
  receiver.mjs    optional — your own webhook receiver, not in the ZIP
  src/            official only — first-party host surface code, not in the ZIP
```

Copy folder → edit `manifest.json` → pack → drag-drop install:

```sh
cp -r plugins/sample plugins/my-plugin     # or: npm run plugin:init -- my-plugin
# edit plugins/my-plugin/manifest.json (en AND ar labels, minimal permissions)
npm run validate:plugin -- plugins/my-plugin/manifest.json
npm run plugin:pack -- plugins/my-plugin --zip my-plugin.zip
# students drop my-plugin.zip in Settings → Plugins and review before installing
```

`plugin:pack` takes the folder and zips only `manifest.json` +
`README.md` + `LICENSE` from its root — `src/`, `index.json` and
`receiver.mjs` never enter the ZIP. Packing any official folder the
same way yields a valid ZIP too (guarded by
`npm run test:plugins-folder`); the one thing a student cannot do is
re-install it under its `osler.*` id, because that namespace is
reserved and external installs are forced to `community` trust. Fork
it under your own id and it installs like any community plugin.

## Modify an official plugin

`plugins/<name>/manifest.json` is the **single source of truth**. The
Worker imports it directly (`cloudflare/worker/src/plugin-platform.ts`
builds `OFFICIAL_PLUGINS` from these files), so editing name,
description, permissions, settings, actions/pages/search items and
rebuilding is all it takes — no site-code edits for manifest, settings
or surfaces. Bump `version` when you change it, exactly like a
community update: students get same-permission updates automatically
and a consent diff when permissions grow.

First-party UI/logic that the host renders for an official plugin
lives in that plugin's own `src/` (calculator surface, pomodoro
widget, excalidraw surface, Anki export dialog) and is imported as
`@plugins/<name>/src/...`. It is **not** part of the installable
package: declarative plugins run no code in the Osler page, official
or community. The `src/` code is how Osler itself implements the
host-rendered surface the manifest declares.

## Add a new official plugin

1. `npm run plugin:init -- <name>` (scaffolds `plugins/<name>/`), or
   copy `plugins/sample/`.
2. Set `id` to `osler.<name>`, `trust` to `first-party`, declare only
   the permissions its surfaces need.
3. Import its manifest in `cloudflare/worker/src/plugin-platform.ts`
   and add it to `OFFICIAL_PLUGINS` (catalog order = array order).
4. If it needs a host-rendered surface, put the code in
   `plugins/<name>/src/` and wire the one mount point in the site.
5. `npm run test:plugins-folder` must stay green.

## One unified system — surfaces & permissions

Official plugins go through the **same** system as third-party ones:

- Same manifest schema (`_schema/manifest.schema.json`) and the same
  validator (`validatePluginManifest` in the Worker, mirrored by
  `scripts/validate-plugin-manifest.mjs`): every surface requires its
  permission for everyone (e.g. an `anki-export` action requires
  `export.anki`, search items require `ui.search`, dashboard cards
  `ui.dashboard`, navigation pages `ui.navigation`, quiz themes
  `ui.quizTheme`, webhook events `webhooks.send` + declared domains).
- Same catalog → preview/consent (manifest hash + every permission
  accepted) → install → enable/disable → update-diff → uninstall flow,
  same settings/data/webhook/progress endpoints, same admin trust
  allowlist (`allowedTrust`) gating.
- The official catalog is simply a built-in source
  (`osler://official-plugins`) instead of a fetched GitHub-raw index.

The only documented divergences, all anti-spoofing, none a permission
bypass:

- `osler.*` ids are reserved: external sources and local ZIPs cannot
  claim them, and their trust is forced to `community`.
- Host widgets (`kind: "widget"` — pomodoro, excalidraw, calculator,
  urworld, notion-library, google-translate, voice-dictation, spotlight, upsilon)
  are Osler's own UI, so only `osler.*` manifests may declare them,
  each in its fixed slot (`HOST_WIDGET_SLOTS`). A community plugin
  gets every declarative surface instead (pages, actions, search,
  context menu, dashboard, navigation, quiz theme, question/
  flashcard/article/command-palette actions, progress, webhooks,
  settings, data).
- A few host endpoints/UI sections exist for a specific official
  surface (Anki content export, calculator firmware settings, upsilon embed settings,
  excalidraw drawing data, my-content local library page/session/search) and are gated on that plugin being
  installed + effective-enabled, like any permission check.

## `plugins/_host/` — the host runtime, not a plugin

`_host/` is the code that renders and runs **any** plugin: manifest
types, the client API, surface dispatch (search/context-menu/
dashboard/navigation/contextual actions), the local ZIP reader, the plugin page
and dashboard card. It lives beside the plugins so the whole plugin
system is in one place, but it is site code — it has no manifest and
cannot be installed, packed or uninstalled. Site code imports it as
`@plugins/_host/...`; plugin `src/` code may too.

Contract docs: `docs/plugins.md` (EN) / `docs/plugins.ar.md` (AR),
authoring guide: `docs/plugin-authoring.md`.
