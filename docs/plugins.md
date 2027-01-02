# Plugins — the agent contract

Canonical contract for Osler plugins (apiVersion 1). If you are an agent
asked to create, publish, install, review or debug a plugin, this page plus
the machine-readable schemas is the whole surface:

- Manifest schema: [`../plugins/_schema/manifest.schema.json`](../plugins/_schema/manifest.schema.json)
- Source-index schema: [`../plugins/_schema/index.schema.json`](../plugins/_schema/index.schema.json)
- Copyable example: [`../plugins/sample/`](../plugins/sample/README.md)
  (study-timer page + settings + webhook action + `receiver.mjs`)
- Offline validator: `node scripts/validate-plugin-manifest.mjs <manifest> --index <index>`
- Step-by-step authoring guide (templates per surface): [`plugin-authoring.md`](plugin-authoring.md)
- Scaffold/pack: `npm run plugin:init -- <name> [--surface all|page|search|context-menu|dashboard|navigation|quiz-theme|progress|webhook|question|flashcard|article|command-palette]` (scaffolds `plugins/<name>/`) · `npm run plugin:pack -- plugins/<name> --zip <plugin.zip>` (local file; the folder root is the package) · `npm run plugin:pack -- plugins/<name> --index <index> --manifest-url <raw-url>` (GitHub source)
- Skill: [`../skills/osler-plugin-authoring/SKILL.md`](../skills/osler-plugin-authoring/SKILL.md)
- Worker source of truth: `cloudflare/worker/src/plugin-platform.ts`
  (validation) and `cloudflare/worker/src/plugins.ts` + `anki.ts` (routes).
  On any conflict, the Worker code wins and this page is the bug.

Arabic summary: [`plugins.ar.md`](plugins.ar.md). Anki specifics:
[`plugins/anki/ANKI.md`](../plugins/anki/ANKI.md). HTTP reference: [`api-reference.md`](api-reference.md)
§6.1.

## One structure for official and community plugins

Every plugin is one folder in the top-level `plugins/` directory and
the folder root is the installable package (`manifest.json` +
`README.md` + optional `LICENSE` — exactly the drag-and-drop ZIP
allowlist): `plugins/anki`, `plugins/webhooks`, `plugins/pomodoro`,
`plugins/excalidraw`, `plugins/calculator` (official),
`plugins/sample` (copyable example), `plugins/_schema/` (schemas) and
`plugins/_host/` (the host runtime that renders any plugin — site
code, not a plugin). Guide: [`../plugins/README.md`](../plugins/README.md).

Official manifests are the single source of truth in their folders;
the Worker imports them to build its official catalog. Same schema,
same validator (every surface requires its permission, official or
not), same consent/install/update/uninstall flow, same
settings/data/webhook/progress endpoints, same admin trust allowlist.
Copy any folder, edit the manifest, `npm run plugin:pack --
plugins/<name> --zip <name>.zip`, and it installs by drag-and-drop
like a community plugin — under your own id, because `osler.*` is
reserved and external installs are forced to `community` trust. The
only other divergence is anti-spoofing: host widgets
(`kind: "widget"`, Osler's own UI in `plugins/<name>/src/`, never in
the ZIP) may only be declared by `osler.*` manifests, each in its
fixed slot; community plugins use every declarative surface instead.

## What a plugin is — and is not

**Is:** a declarative manifest (Tier 1) plus, optionally, an external
service of the maker's that receives signed webhooks (Tier 0). The host
renders the manifest's pages, action buttons and settings fields with
Osler's own UI, per student. Official plugins: `osler.anki` (Anki export),
`osler.webhooks` (signed event webhooks), `osler.pomodoro` (floating
focus timer), `osler.excalidraw` (drawing pages in Notes) and
`osler.calculator` (scientific calculator running the student's own
fx-991ES PLUS firmware in a same-origin WASM emulator core; the firmware
file is supplied by the student, stored only in their browser's
IndexedDB, never uploaded, and deleted on uninstall), plus six
off-by-default official plugins a student installs from the Settings
marketplace only if wanted — `osler.notion-library` (published Notion
pages read as Library articles; links in plugin data, article framed
from `*.notion.site`), `osler.google-translate` (context-menu
translation via Google's free endpoint; the selection is sent only on
a confirmed tap and the item hides under copy protection),
`osler.voice-dictation` (on-device tinyASR dictation in written-answer
fields; engine/WASM/model load lazily on first microphone tap, model
cached after one download, audio never leaves the device) and
`osler.spotlight` (floating Spotlight-style search bar over the global
index + quick actions, lazy on open) and `osler.upsilon` (graphing
calculator framing NumWorks' official simulator embed from
www.numworks.com — declared domain, online-only, sandboxed
cross-origin frame, companion embed.js never loaded in the page,
no account data sent) and `osler.my-content` (the student's
own questions and articles in a separate section: local IndexedDB only,
shared on the device, never synced, JSON import/export, solved in the
native QBank player/core, deleted on uninstall; the offline enabled
flag is bound to the account that enabled it and expires after
14 days, so another account — or a revoked/kill-switched plugin —
cannot reach the library through a stale device flag, and the
pool/content loaders re-check enablement on every read) — built
into the Worker
(`osler://official-plugins`); there is no external official source.

**Is not:** no plugin code runs on the Osler server, in the Osler page, or
anywhere else Osler controls. There is no iframe/sandbox UI for
community plugins (Tier 2); the sandboxed frames are official
surfaces only — the graphing calculator framing NumWorks' official
simulator embed (declared domain, online-only, cross-origin, no
embed.js in the page) among them. There is no
OAuth hosted app (Tier 3), no JS bundle, no server function, no proxy, no
plugin token/API key, and no MCP access to plugin routes. A plugin cannot
inject into or modify core pages, read other students' data, or act while
disabled/revoked. Compute lives in the maker's own service (reached by
webhooks) or nowhere.

Installs are **personal to one student**. The super admin governs the
instance (below); cohort/batch admins have no plugin role. External
plugins are always forced to `community` trust and external `osler.*` IDs
are reserved and refused.

## Capability matrix (live vs declared-only)

Do not promise a declared-only row to a user. "Declared-only" means the
schema names it but no host surface consumes it — and a community
manifest requesting a declared-only permission or webhook event is
**refused at validation**, so consent is never collected for a
capability the host cannot honour. (The official Webhooks manifest
lists the declared-only events for its catalogue page; they still
never emit.)

### Permissions

| Permission | Status | What actually happens |
| --- | --- | --- |
| `content.read` | live | Bounded content read (§Content read), session only |
| `content.readPaid` | live | Same, for paid items the student is entitled to |
| `export.anki` | live | Anki export door (official plugin in practice) |
| `export.content` | **declared-only, refused** | No exporter consumes it; validation rejects the request |
| `import.content` | **declared-only, refused** | No importer exists; validation rejects the request |
| `plugin.data` | live (API only) | Per-student KV via session routes; no generic UI, no token access |
| `plugin.settings` | live (storage) | Host renders fields, values stored; **no consumer reads them** — neither Osler code nor the maker's service (no token API). Secrets are write-only |
| `ui.action` | live | Action buttons (settings modal, and the surfaces below) |
| `ui.page` | live | Declarative pages, host-rendered at `/plugins/?plugin=&page=` |
| `ui.search` | live | ≤10 static search entries, matched locally, ≤4 rows shown, after Notes before Settings |
| `ui.contextMenu` | live | ≤3 items below a separator in the content context menu |
| `ui.contextSelection` | live | Selected text (≤1000 chars) rides to the plugin's own webhook only after the student confirms the send preview; never audited |
| `ui.dashboard` | live | ≤1 host-rendered card; opt-in extra, starts hidden, student shows/reorders in Settings → Dashboard |
| `ui.navigation` | live | ≤1 page in navigation (desktop Plugins group, mobile Learn hub; never a 5th mobile tab; ≤3 shown across plugins) |
| `ui.quizTheme` | live | ≤5 declarative quiz themes (numeric OKLCH tokens + layout enums, contrast-validated); student selects in quiz settings, snapshot pinned at session start, install never auto-applies |
| `ui.questionActions` | live | ≤3 actions beside a question, rendered only after the answer is revealed (tutor/review), never in a timed or official exam; context is question/pack ids only |
| `ui.flashcardActions` | live | ≤3 actions beside a flashcard, rendered only after the card is flipped; context is card/pack ids only |
| `ui.lessonToolbar` | live | ≤3 actions in the article reader toolbar; context is the article path (percent-encoded) only |
| `ui.commandPalette` | live | ≤3 command rows in global search, matched locally by label; no context |
| `ui.notesActions` | live | ≤3 actions in the notes-editor menu (Notes studio + QBank/flashcard/library notes panel); context is the note id only — never its title or body |
| `ui.videoToolbar` | live | ≤3 actions in the video player header; context is the authored video id + node uid only — never the title, description, stream URL or source id |
| `ui.planActions` | live | ≤3 actions in the study-plan page header; no context — never plan counts, weak topics, exam pressure or any progress |
| `progress.read` | live | Aggregate-first QBank progress (totals, then ≤50 scoped records); no content bodies |
| `progress.write` | live, separate consent | Semantic ops only (`setFlagged`/`setDismissed`/`recordReview`), student-confirmed, capped, audited, undoable; never correctness/attempts/timestamps/exam |
| `network.declared` | live (allowlist) | Gates link actions, page link blocks and webhook hosts. **No Osler proxy and no client fetch helper** |
| `webhooks.send` | live | Student-chosen HTTPS endpoints receive signed events |
| `notifications.send` | **declared-only, refused** | Push notifications are a core feature, not plugin-driven |
| `ai.provider` | **declared-only, refused** | AI providers are instance/student config, not plugins |

### Action slots

| Slot | Status |
| --- | --- |
| `settings.sections` | live — buttons in the plugin's settings modal |
| `context.menu` | live — ≤3 items below a separator; page/link/webhook/progress kinds (plus a host `widget` action for official plugins, e.g. the calculator opens its floating surface; no selection is passed); selection only with `ui.contextSelection` + per-send preview |
| `question.actions` | live — ≤3 per plugin in the question toolbar menu, **only after the answer is revealed** (tutor mode or review; the button stays disabled before that) and never while a restricted (timed/official exam) session runs; page/link/event/progress kinds plus official host widgets; context is `{questionRef, packUid}` ids only, and link/event/progress actions confirm first naming the plugin and destination |
| `flashcard.actions` | live — ≤3 per plugin in the flashcard study header, **only after the card is flipped**; page/link/event kinds plus official host widgets (progress writes belong to questions); context is `{cardId, packUid}` ids only |
| `lesson.toolbar` | live — ≤3 per plugin in the article reader toolbar (desktop header, mobile floating toolbar, floating article modal); page/link/event kinds; context is `{articleRef}` (percent-encoded article path) only — never the article body or a selection |
| `command.palette` | live — ≤3 per plugin as command rows in global search (including the Spotlight variant, same panel), matched locally by label/description/plugin name, ≤4 rows shown; page/link/event kinds plus official host widgets; no context |
| `dashboard.widgets`, `navigation`, `admin.cohortTabs` | **declared-only** action slots — dashboard/navigation surfaces are `contributes.dashboardCards` / `pages[].navigation`, not these slots |
| `floating.widgets` | live for official plugins only — a `widget` action naming a host widget (`target: "pomodoro"` floating timer, `target: "calculator"` floating scientific calculator, also reachable from `context.menu` and `settings.sections`), rendered by Osler's own surfaces when the student installs and enables it. Community manifests cannot claim the `osler.` namespace or a `widget` action (validation refuses both), and no third-party code runs in the page |
| `notes.actions` | live — ≤3 generic actions per plugin in the notes-editor menu beside the note title (the shared editor: Notes studio and the QBank/flashcard/library notes panel), page/link/event kinds, context is `{noteId}` only — never the note title, body, tags or folder, and no selection (that stays context-menu-only behind `ui.contextSelection` + per-send confirm); hidden while a restricted (timed/official exam) session runs, like every contextual surface. The slot also hosts the official drawing plugin's `widget` action (`target: "excalidraw"`), rendered by Osler's own lazy Excalidraw editor as drawing pages inside Notes; that host widget is first-party-only and needs no `ui.notesActions` consent, so existing drawing installs neither park nor re-consent. Its scene lives in `plugin.data` (1 MiB total, chunked under the 64 KiB per-value cap), images/embeds/libraries are off, and uninstalling deletes the drawings. See [`plugins/excalidraw/NOTES-SPIKE.md`](../plugins/excalidraw/NOTES-SPIKE.md) |
| `video.toolbar` | live — ≤3 per plugin in the video player header; page/link/event kinds plus official host widgets; context is `{videoRef, packUid}` (authored video id + node uid) only — never the title, description, stream URL or upstream source id, so a signed/paid stream address cannot ride to a plugin service; hidden while a restricted session runs |
| `plan.actions` | live — ≤3 per plugin in the study-plan page header; page/link/event kinds plus official host widgets; **no context** — due/weak/fresh counts, weak topics, exam title/pressure and all progress stay in Osler, the action only learns it was tapped; hidden while a restricted session runs |

Action kinds: `page` opens the declared page, `link` opens the
declared-domain URL in a new tab, `webhook` queues the declared event to
that plugin's own webhooks, `progress` runs one semantic progress op
(`flag|unflag|dismiss|undismiss|review`, needs `progress.write` and a
question in context), `anki-export` scrolls to the Anki link card.
`destructive: true` and every `progress` action require an explicit
in-UI confirmation; the server refuses `confirm` ≠ true. Surface
invocations carry `context.surface`
(`search|dashboard|contextMenu|question|flashcard|lesson|commandPalette|notes|video|plan`)
and the server re-checks that surface's permission, the student's
per-surface toggle, **and that the action lives on that surface**
(search/dashboard actions are bound by the item/card referencing them;
context-menu and contextual actions by their slot, via the one
`PLUGIN_ACTION_SURFACES` registry). Context is identifiers only and
only the keys the invoking surface owns (question: `questionRef` +
`packUid`; flashcard: `cardId` + `packUid`; article: `articleRef`;
notes: `noteId`; video: `videoRef` + `packUid`; command palette and study plan: none); cohort/semester ids are never taken from the
client. The restricted-session gate is client-side (the host never
renders contextual surfaces during a timed/official attempt, and
re-checks at tap time); progress writes additionally refuse exam
records server-side. There is still no server-side active-exam
signal, so a crafted API call by the student themself is bounded by
consent, toggles and kind checks, not by exam state — the same
documented residual as the context menu. An omitted surface means the
Settings card: only `settings.sections` actions (and official host
widgets) run that way. Declared-only slots never execute through the
API, and every action kind re-checks its consented permission
(`ui.action` always; `ui.page`/`network.declared`+declared domain/
`webhooks.send`/`export.anki`/`progress.write` per kind).
Surfaces are static declared data: no maker call happens on keystroke,
selection or render.

### Events

| Event | Status | Payload `data` |
| --- | --- | --- |
| `plugin.installed` | live, scoped to the installed plugin | `{pluginId, version}` |
| `plugin.updated` | live, scoped | `{pluginId, version}` |
| `plugin.enabled` / `plugin.disabled` | live, scoped | `{pluginId}` |
| `plugin.action` | live, scoped (webhook-kind actions emit their declared target event instead) | `{pluginId, actionId, …context}` — context is a per-surface allowlist (`questionRef`/`packUid`, `cardId`/`packUid`, `articleRef`, `noteId`, `videoRef`/`packUid`, or empty from the study plan; charset/length-checked, never cohort/semester from the client); from the Settings card and command palette it is empty |
| `anki.exported` | live, broadcast to every enabled plugin declaring it | `{reservationId, created, copy, updated, skipped, failed, free, paid}` or `{reservationId, apkg, free, paid}` — counts only |
| `content.published` | **never emitted to plugins** | — |
| `user.registered` | **never emitted to plugins** | — |

### Other declarations

- Exporters: only `"anki"` exists; any other exporter id is refused.
- `offline.mode` (`cache`/`queue`/`crdt`): **label only** — no offline
  engine. Use `online-only` unless declaring intent.
- Settings/secrets/data: stored per student (secrets encrypted, never
  returned, `secretSet` only). No consumer/token API reads them back out.

## Quickstart (create → publish → install → test)

```bash
npm run plugin:init -- my-plugin --id com.example.my-plugin --name "My plugin"
# edit my-plugin/manifest.json: EN *and* AR labels, real networkDomains,
# author/license/homepage. Remove permissions you do not use.
npm run plugin:pack -- my-plugin/manifest.json --index my-plugin/index.json \
  --manifest-url https://raw.githubusercontent.com/YOU/REPO/main/manifest.json
node scripts/validate-plugin-manifest.mjs my-plugin/manifest.json --index my-plugin/index.json
git -C my-plugin init && git -C my-plugin add -A && git -C my-plugin commit -m "plugin" # then push to GitHub
```

Two install paths, same consent:

- **Local file (drag-and-drop ZIP or manifest.json).** Package allowlist
  is exactly `manifest.json` + `README` + `LICENSE`, ≤512 KiB, ≤8 files,
  ≤512 KiB unpacked, manifest ≤256 KiB, compression ratio ≤20;
  duplicates/collisions, traversal, symlinks, encrypted entries, nested
  archives and code files refuse the package. The browser parses the ZIP
  and sends **only the manifest JSON**; the Worker re-validates, forces
  community trust, refuses `osler.*`, and hashes it itself. Dropping
  opens the review, never installs. Provenance is honest
  (`Local file: name.zip`, community, not reviewed), there is **no
  auto-update** (update = drop a newer file and review the diff), and
  every drop over an existing install is a carry-over diff consent.
  Only the manifest is installed; README/LICENSE are listed, never
  uploaded or run. Pack one with
  `npm run plugin:pack -- manifest.json --zip my-plugin.zip --readme README.md`.
- **GitHub source.** Push and share the raw `index.json` URL (below);
  updates can then be checked/applied in Settings.

Student side: Settings → Plugins → drop a file, or Sources → paste the
raw `index.json` URL → Install → read the consent card (permissions in
plain EN/AR, declared domains, trust, author, license, homepage, source,
offline mode, quota, events/actions/pages/settings incl. secret fields,
surfaces, exporters; `progress.write` gets its own warning checkbox) →
install. Consent pins the exact manifest hash and permission set
previewed; if the manifest changes between preview and install, install
refuses (`manifest_changed`) and re-preview is required. Installed
plugins are compact rows opening a settings modal (declared settings
host-rendered and merged with Osler UI, per-surface toggles, actions,
pages, webhooks, update/uninstall, progress undo).

Test a webhook: run `receiver.mjs` from the example (or your service)
behind public HTTPS, add its URL under the plugin's Webhooks, copy the
one-time secret into the receiver, press **Send test** (delivers the
first subscribed event with `{test: true, …}`), then press the plugin's
action button.

## Manifest reference

Required: `id`, `version`, `apiVersion: 1`, `name`, `description`,
`author`, `license`, `trust`, `permissions`, `offline.mode`. `$schema` is
allowed and ignored by the Worker. Full field rules are in
`manifest.schema.json`; the non-obvious ones:

- `id`: `^[a-z0-9][a-z0-9._-]{2,127}$`. `version`: semver.
- Every label is `{en, ar}`, both non-empty (≤500 chars each).
- `homepage`/`repository`: https, no credentials.
- `networkDomains`: ≤20 exact domains, requires `network.declared`.
  A domain must be a specific registrable domain: public suffixes and
  shared-hosting platforms (`co.uk`, `github.io`, `workers.dev`,
  `pages.dev`, `netlify.app`, `vercel.app`, …) refuse, because host
  matching allows subdomains and consenting to the platform would
  consent to every tenant. A specific tenant (`myname.github.io`,
  `example.co.uk`) is allowed. The single wildcard exception is
  `*.notion.site`, reserved for the official `osler.notion-library`
  plugin: published Notion workspaces are tenant hosts, so no exact
  domain can name them, and the consent screen shows the wildcard as
  declared. Every other plugin declaring it (or any wildcard) refuses.
  Labels are stripped of bidi/zero-width
  characters at validation.
  Link-action targets, page link-block `href`s and webhook URLs must be
  on a declared domain (subdomains count). Exception: a plugin declaring
  **no** domains (the official Webhooks plugin) lets the student point
  webhooks at their own service — deliberate, student-chosen.
  Delivery is additionally capped per destination host across all
  accounts (60/min per isolate, shared with admin webhooks): excess
  plugin deliveries defer a minute with their attempt un-spent, so a
  shared receiver delays instead of losing events and one host cannot
  be hammered by many accounts pointing at it. Webhook signing secrets
  and secret settings are encrypted at rest with context-separated
  keys (a ciphertext written for one purpose does not decrypt as
  another); the root key is still `JWT_SECRET`, so rotating it makes
  stored plugin secrets undecryptable (webhook delivery then fails
  closed) — a dedicated field-encryption secret with re-encryption is
  the remaining migration.
- `storageQuotaBytes`: 0–1 MiB, default 256 KiB (`plugin.data` total).
- `contributes.actions` ≤50 (context-menu and each contextual slot ≤3), `pages` ≤20 (blocks ≤50,
  navigation ≤1), `settings` ≤50 (stored values ≤32 KiB total; labels
  asking for passwords/one-time codes/payment or ID credentials refuse),
  `searchItems` ≤10, `dashboardCards` ≤1, `quizThemes` ≤5,
  `exporters` ≤20. IDs/keys must be unique within each list.
- Search/dashboard entries reference a page/link/webhook/progress action
  by `actionId`. Dashboard `source: "progress-summary"` needs
  `progress.read`. Quiz-theme tokens are numeric OKLCH `{l,c,h}` only
  (no CSS strings anywhere); text contrast ≥4.5:1, accent ≥4.5:1
  against the host-pinned primary-foreground (it becomes the primary
  fill) and ≥3:1 against its backdrop and surface;
  `text` and `background` must be declared together (a lone token is
  illegible in one host mode), `surface` needs `text`, `mutedText`
  needs a declared backdrop, and `correct`/`incorrect` must be
  clearly separated colours (OKLab distance ≥0.15) each contrasting
  ≥3:1 with their backdrop and surface;
  layout is enums (density/choices/width/header/font/radius).
- Setting types `text|number|boolean|select|secret`; a `default` must
  be the field's own type; `select` needs 1–50 non-empty options unique
  as stored (values truncate at 200 chars) and a default among them;
  **`secret` fields must not carry a default**. Page ids **and paths**
  must be unique.
- Permission requirements: actions→`ui.action`, pages→`ui.page`,
  navigation pages→`ui.navigation`, searchItems→`ui.search`,
  context-menu actions→`ui.contextMenu`, question/flashcard/article/
  command-palette/notes/video/plan actions→`ui.questionActions`/`ui.flashcardActions`/
  `ui.lessonToolbar`/`ui.commandPalette`/`ui.notesActions`/`ui.videoToolbar`/`ui.planActions` (two kinds are
  exempt: the export kind, whose consent is the export permission and which
  keeps its dedicated host button, and the first-party host-widget kind —
  neither runs through the generic menu; progress actions run only from
  `question.actions` or the context menu), dashboardCards→`ui.dashboard`,
  quizThemes→`ui.quizTheme`, progress actions→`progress.write`,
  settings→`plugin.settings`, webhookEvents→`webhooks.send`,
  domains→`network.declared`, `anki` exporter / `anki-export` action→
  `export.anki`. A `webhook` action's `target` must be one of the
  declared `webhookEvents`. A `page` action's `target` must be a declared
  page id. Unknown permissions/slots/events/kinds refuse the manifest.
  No plugin JS/HTML/CSS/SVG/iframe/font/image URL/selector/class/template
  is accepted anywhere, including ZIP, settings, surfaces and themes.

## Source index, publishing, updates

Index: `{version: 1, plugins: [{id, version, manifestUrl, sha256}]}`,
≤200 entries, no duplicate ids, `manifestUrl` GitHub-raw only
(`https://raw.githubusercontent.com/<owner>/<repo>/<ref>/<path>`),
`sha256` = hex SHA-256 of the **exact manifest file bytes** — any edit,
even whitespace, changes it. Re-run `plugin:pack` after every edit and
bump `version`; never reuse a version for different content.

Fetching: index ≤512 KiB, manifest ≤256 KiB, **4 MiB total per source
catalog** (index + manifests; entries past the budget land in
`catalogErrors` as failed), 10 s timeout, redirects refused,
hash/id/version verified. Manifests are fetched with bounded
parallelism (8) and **per-entry isolation**: one bad manifest lands in
`catalogErrors` and does not poison the source. Catalogs are cached
per-isolate for 60 s, so a just-pushed update can take up to a minute to
appear. The index URL in the shipped example
(`example/osler-plugins`) is fictional — replace it with your repo.

**Update semantics.** Check-update compares the source manifest with the
consented one. It auto-applies only a version bump with *no*
consent-relevant difference. Any of these parks as a pending update
for explicit approval, with the full diff shown (version, API
version, default-installed, name/description in both languages,
identity/trust/offline/quota, permissions, domains, surfaces, and
every action/page/setting/search/dashboard/theme contribution —
including page block text and action retargets) and **Keep current
version** (reject) beside apply: added/removed permissions, network
domains, webhook events, actions, pages, settings (incl. secret
fields), exporters, search/dashboard/theme contributions, author,
license, homepage, repository, name, **description** (it carries
consent disclosures), trust, offline mode, storage quota,
default-installed status, API version, **downgrade**, or
**same-version content change**. A newly granted `progress.write`
always parks. Applying re-validates the parked manifest against the
install as it stands (base hash, added permissions and reasons are
recomputed; a stale or corrupt pending update is cleared and refused
`409 pending_stale` / `pending_corrupt`) and requires accepting every
added permission, explicit `confirmUpdate`, and — when the update
newly grants `progress.write` — its separate `confirmProgressWrite`.
Refusing keeps the old version running. Removing a source **disables**
its installs and clears pending updates for **all** of them, enabled
or not, in one batch (data kept); an install whose source row is gone
fails closed everywhere (`sourceMissing: true`, re-enable/apply/action/
page/data-write refused `409 source_missing` or 404) until the source
is re-added and the plugin reinstalled, or it is uninstalled.

**Reinstall / carry-over.** Installing an id already installed from a
*different* source would carry settings, secrets, data and webhooks to
the new source and re-enable it. The server refuses without
`confirmCarryover: true` (`409 carryover_confirmation_required`); the
consent card shows the warning and requires the checkbox. Reinstalling
over an existing install is an update: a security-relevant diff or
downgrade needs `confirmUpdate: true` (`400 confirm_update_required
{reasons}`) on any source, and any install path that newly grants
`progress.write` needs `confirmProgressWrite: true` (`400
progress_write_confirmation_required`) — preview reports
`updateReasons`, `addedPermissions` and `requiresProgressWriteConfirm`
so the consent card can collect both up front. **Disable** keeps
everything;
**uninstall** (explicit `confirmDeleteData`) permanently deletes data,
settings, secrets, webhooks and deliveries, and stays available while
plugins are disabled/revoked. The client then purges the plugin's
local footprint through one registry (`plugins/_host/local-purge.ts`:
firmware/simulator/My Content databases, geometry/install/flag/prefs
keys, dictation model cache, tracker records); database deletions
are checked, so a delete blocked by another tab is reported as
incomplete instead of a clean uninstall.

## Runtime API (session only)

All routes require the student's session. **API/MCP tokens cannot reach
plugin routes** — there is no token door for makers, by design. Errors are
`{error, code?}` with the HTTP status; common codes below. Mutations are
audit-logged (settings audit records keys only, never values/secrets).

| Route | Body → response |
| --- | --- |
| `GET /v1/plugins` | → `{enabled, allowedTrust, anki, sources[], installs[], actions[], pages[], searchItems[], dashboardCards[], navigationPages[], quizThemes[], extensionPoints, permissions, events}` (surfaces only for effective-enabled, consented, toggled-on installs). Install view: manifest (null + `manifestError` when the stored manifest is corrupt/quarantined), consented `permissions`, public `settings`, `secretSet[]`, `surfaces`, `localFileName`, `enabled`, `effectiveEnabled`, `revoked`, `trustAllowed`, `sourceMissing`, `pendingUpdate{version,hash,addedPermissions,reasons,manifest}`, `pendingError` |
| `POST /v1/plugins/sources` | `{url, name?}` → `201 {source, plugins[], catalogErrors[]}`; `400 invalid_source_url` (non-GitHub-raw), `400 source_unreadable`, `403 plugins_disabled` |
| `DELETE /v1/plugins/sources/:id` | → `{ok, disabledInstalls}` (installs from it are disabled) |
| `GET /v1/plugins/catalog?sourceId=` | → `{sourceId, plugins[], catalogErrors[]}`; `404 source_not_found` |
| `POST /v1/plugins/preview` | `{sourceId, pluginId}` → catalog entry + `trustAllowed`, `revoked`, `updateReasons[]`, `addedPermissions[]`, `requiresProgressWriteConfirm`, `existingInstall{sourceId,sourceUrl,version,enabled,sameSource}` |
| `POST /v1/plugins/local/preview` | `{fileName, manifest}` → consent entry (`sourceKind:"local"`, `updateReasons`, `addedPermissions`, `existingInstall`); `400 invalid_manifest/reserved_plugin_id/invalid_local_file` |
| `POST /v1/plugins/local/install` | `{fileName, manifest, manifestHash, acceptedPermissions[], confirmCarryover?, confirmUpdate?, confirmProgressWrite?}` → install; carry-over confirmation required over any existing install, update confirmation on any security diff, progress-write confirmation when declared |
| `PATCH /v1/plugins/:id/surfaces` | `{search?, contextMenu?, dashboard?, navigation?, quizTheme?, questionActions?, flashcardActions?, lessonToolbar?, commandPalette?, notesActions?, videoToolbar?, planActions?}` → `{install}` (per-surface toggles) |
| `GET /v1/plugins/:id/progress` | `progress.read` → `{summary}`; `?records=1&limit≤50` adds scoped records |
| `POST /v1/plugins/:id/progress/write` | `progress.write`, `{ops:[{op,uid,qid,value?}], confirm:true}` ≤50 ops (exact duplicates deduped; ops on one record accumulate) → `{written, writeId}`; extra fields (correct/attempts/…) refuse; exam records refuse; scoped records match only their own cohort/semester |
| `POST /v1/plugins/:id/progress/undo` | Restores the newest write snapshot (≤20 kept) → `{restored, skipped}`; a key is restored only while it still equals what the plugin wrote (newer student progress is skipped, never clobbered); corrupt snapshot `409 progress_undo_corrupt` |
| `POST /v1/plugins/install` | `{sourceId, pluginId, manifestHash, acceptedPermissions[], confirmCarryover?, confirmUpdate?, confirmProgressWrite?}` → `201/200 {install}`; `409 manifest_changed`, `409 carryover_confirmation_required`, `400 permissions_not_accepted{missing}` / `confirm_update_required{reasons}` / `progress_write_confirmation_required`, `403 plugin_revoked` / `trust_not_allowed` / `plugins_disabled` |
| `PATCH /v1/plugins/:id` | `{enabled}` → `{install}`; enabling refused `409 source_missing` / `manifest_corrupt` (disabling always works) |
| `DELETE /v1/plugins/:id` | `{confirmDeleteData: true}` → `{ok, deletedData}`; else `400 confirm_delete_data` |
| `POST /v1/plugins/:id/check-update` | → `{updateAvailable, applied?, version?, addedPermissions?, reasons?}` |
| `POST /v1/plugins/:id/apply-update` | `{acceptedPermissions[], confirmUpdate: true, confirmProgressWrite?}` → `{install}`; `409 no_pending_update` / `pending_stale` / `pending_corrupt` / `source_missing`, `400 permissions_not_accepted` / `confirm_update_required{reasons}` / `progress_write_confirmation_required` |
| `POST /v1/plugins/:id/reject-update` | → `{install}` (keeps current version) |
| `PUT /v1/plugins/:id/settings` | `{values}` → `{install}`. Type/select/length (≤4096) and declared number ranges (`min`/`max`/`step`, number fields only) checked per field; `null` clears; secrets encrypted, never returned. Blocked when plugins disabled/revoked/trust disallowed; allowed while the install itself is disabled |
| `GET/PUT/DELETE /v1/plugins/:id/data/:key` | PUT `{value}` → `{key, bytes}`. Key ≤256 chars, value ≤64 KiB, total ≤ manifest quota (`413 plugin_quota_exceeded` / `data_value_too_large`). PUT needs effective-enabled; GET/DELETE work while disabled. Client wrappers: `getPluginData/putPluginData/deletePluginData` in `plugins/_host/api.ts` |
| `GET /v1/plugins/:id/pages/:pageId` | → `{pluginId, page}` (effective-enabled + consented `ui.page` only) |
| `POST /v1/plugins/:id/actions/:actionId` | `{context?: {surface?, …}, confirm?}` → `{kind, target}` or `{kind:"webhook", queued}`; `400 confirm_required` for destructive/progress actions without `confirm: true`; 404 when the surface, slot or kind permission does not allow the invocation |
| `GET /v1/plugins/:id/webhooks` | → `{webhooks[], deliveries[]}` (latest 50 each; no secrets) |
| `POST /v1/plugins/:id/webhooks` | `{url, events[]}` → `201 {webhook, secret}` — **secret shown once**. Every requested event must be declared and live, else `400 invalid_events{invalid[]}` (nothing is silently filtered). ≤10 per plugin (`429 webhook_limit`); `400 invalid_webhook_url` / `undeclared_domain` |
| `DELETE /v1/plugins/:id/webhooks/:wid` | → `{ok}` (deliveries deleted too) |
| `POST /v1/plugins/:id/webhooks/:wid/test` | → `{deliveryId, delivered, event}` — first still-declared subscribed event, `{test:true}` |
| `POST /v1/plugins/:id/deliveries/:did/replay` | → `{deliveryId, delivered}` for `dead`/`failed` deliveries only (attempts reset; delivery-time checks still apply); pending/in-flight/delivered refuse `409 delivery_not_replayable` |
| `POST /v1/plugins/:id/content` | §Content read |
| `GET /v1/anki/status`, `POST /v1/anki/preview`, `POST /v1/anki/reserve`, `POST /v1/anki/reservations/:rid/complete|apkg`, `GET …/media/:file` | Anki door — see `plugins/anki/ANKI.md` / api-reference §6.1 |

Authorization always uses the **stored consented permissions**, never
whatever a later manifest claims; a corrupt stored set binds to none.

## Content read

`POST /v1/plugins/:pluginId/content` with `{refs: [...]}` (1–10 refs;
`{kind:"question"|"flashcard", uid, path?, id}` or
`{kind:"bank-question", bankId, id}`) → `{items: [{identity, model,
category, title, sourceUrl, fields, tags}], excluded: [{ref, reason}]}`.
Requires an effective-enabled install with consented `content.read`;
paid items additionally need `content.readPaid` **and** the student's own
entitlement — out-of-scope items answer in `excluded`, never leak.
Response cap 256 KiB (`413 too_large`). It **shares the Anki accounting**:
instance Anki must be enabled (`403 anki_disabled`), per-batch free/paid
limits apply (`409 anki_limit`), and delivered items consume the daily
free/paid quota (already-exported identities are not re-counted). This is
deliberately not a bulk-extraction path. Client wrapper:
`readPluginContent` in `plugins/_host/api.ts`.

## Settings, secrets, data

Settings fields render host-side in the plugin's settings modal
(Settings → Plugins → compact row → Settings), merged with Osler's own
UI; secret inputs use `autocomplete="new-password"`, others `off`, and
values are plain text. Non-secret values
round-trip; secret values are AES-GCM encrypted at rest, write-only, and
only `secretSet` is exposed. Nothing consumes settings/secrets/data on
the maker's behalf: no code runs in Osler and no token API exists, so a
secret setting cannot authenticate the maker's service — webhook signing
secrets are the separate, per-webhook mechanism below. Account deletion
removes installs, data, progress-write snapshots, webhooks, deliveries
and sources.

## Webhooks (Tier 0)

A student registers up to 10 HTTPS endpoints per plugin for events the
manifest declares. URL rules: https only, no private/reserved/loopback
addresses in any encoding, no internal suffixes, ≤2048 chars, and — when
the manifest declares domains — host must be declared. Delivery:

```http
POST <student-chosen-url>
content-type: application/json
x-osler-event: plugin.action
x-osler-delivery: <delivery id>
x-osler-timestamp: <unix seconds>
x-osler-signature: sha256=<base64url HMAC-SHA256(secret, "<timestamp>.<rawBody>")>

{"id":"<delivery id>","event":"plugin.action","pluginId":"com.example.study-timer","createdAt":<ms>,"data":{…}}
```

Verify over the **raw body bytes**, compare in constant time, and reject
stale timestamps (the example receiver uses 300 s). Node: see
`../plugins/sample/receiver.mjs`. Python:

```python
import base64, hashlib, hmac, time
def verify(secret: str, timestamp: str, raw_body: bytes, header: str) -> bool:
    if abs(time.time() - int(timestamp)) > 300: return False
    digest = hmac.new(secret.encode(), f"{timestamp}.".encode() + raw_body, hashlib.sha256).digest()
    expected = base64.urlsafe_b64encode(digest).rstrip(b"=").decode()
    return hmac.compare_digest(expected, header.removeprefix("sha256="))
```

Retries: max 5 attempts, backoff 30 s doubling capped at 1 h, then
`dead`; a webhook auto-disables after 10 consecutive failures. Answer
2xx fast; non-2xx/timeout (10 s) counts as failure; redirects are not
followed. Delivery **re-checks** governance, install/webhook enabled,
subscription, declared event, consented `webhooks.send`, declared domain
and URL safety at send time, and **fails closed** (dead, nothing sent) if
the signing secret cannot be decrypted. Payloads carry ids/counts only —
never content bodies.

## Governance

Super-admin instance config `worker.plugins` (Admin → Settings → Plugins
& Anki; config PATCH door is instance-admin only): `enabled`,
`allowedTrust` subset of `first-party|reviewed|community`, `revoked`
plugin ids (kill switch, immediate, data kept until uninstall), and Anki
limits (defaults in `plugins/anki/ANKI.md`, per-cohort/semester overrides). Defaults:
enabled, all trust levels, nothing revoked. Closing plugins blocks
adding sources, installing and running; uninstall/data deletion stays
available. There is no admin inventory of student installs and no
per-student revoke picker — revocation is by plugin id for everyone.

## Security notes & known limits

- Session-only routes; rate buckets apply; SSRF validation on source
  fetches and webhook URLs. **DNS-rebinding residual:** webhook/source
  hostnames are validated textually; a public name that later resolves to
  a private address is not re-resolved by the Worker — treat webhook
  destinations as student-chosen and keep payloads minimal.
- Consent binds hash + permissions; updates park on any
  security-relevant diff (above); carry-over across sources needs
  explicit confirmation; source removal disables its installs.
- Community trust means unreviewed: a community plugin can still ask for
  `content.readPaid` + webhooks and exfiltrate what the student consented
  to, in bounded batches, to declared domains. The consent card and the
  admin trust/revoke switches are the controls.
- Known limits: sources are GitHub-raw or a local file (no other remote
  host, no local auto-update, package files beyond the manifest are not
  installed); no plugin code/UI sandbox; no token/MCP door; settings/data
  have no maker-side consumer; the remaining declared-only slots
  (`dashboard.widgets`, `navigation`, `admin.cohortTabs`, #1179) and
  generic notes-editor actions (#1177) stay declared-only (and never
  execute through the API); share/export/import hooks are likewise
  deferred (#1178); contextual surfaces never render before the
  answer/card is revealed or during a restricted session, but that
  gate is client-side (no server-side active-exam signal yet); `content.published` / `user.registered`
  never emit and community manifests declaring them — or the four
  declared-only permissions — are refused at validation; offline modes
  are labels; catalog cache up to 60 s;
  no admin install inventory. Connectors/MCP are separate systems
  (admin/content tools for agents) and neither extend nor are extended
  by plugins.
