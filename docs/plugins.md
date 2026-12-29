# Plugins

Osler plugins add **actions and new custom pages**. They do not inject into
or modify core pages, and **no plugin code ever runs on the Osler server**:
the MVP is declarative (Tier 1). A manifest describes pages, actions,
settings, exporters and webhook events; the host renders them. Compute
beyond that lives outside Osler — in the student's browser, or at the
plugin maker's own service reached by signed webhooks (Tier 0). Sandboxed
iframe UI (Tier 2) and hosted OAuth apps with review/signing (Tier 3) are
later phases, not part of this MVP.

## Governance

- The **super admin** decides whether plugins are allowed on the instance,
  which trust levels are allowed (`first-party`, `reviewed`, `community`),
  the revoked-plugin kill switch, and the Anki export limits. Batch/cohort
  admins have no plugin governance role.
- Settings live under `worker.plugins` in the instance config document;
  the config PATCH door is instance-admin only, so cohort admins cannot
  change them through the API either. Admin UI: Settings → Plugins & Anki.
- Defaults: plugins enabled, all three trust levels allowed, nothing
  revoked, Anki export enabled with the limits in [anki.md](anki.md).
- If the super admin closes plugins, students cannot add sources, install,
  or run plugins. Uninstall (and its data deletion) stays available.
- Revoking a plugin ID stops it immediately. Student data stays until the
  student uninstalls.

## Sources and installing

- The **official source** is built into the Worker
  (`osler://official-plugins`): `osler.anki` (Anki export) and
  `osler.webhooks` (signed event webhooks). There is no external official
  raw-JSON source yet; the built-in manifests are the source of truth.
- Students may add external sources only while plugins are allowed. A
  source is a raw JSON index URL. **External sources are GitHub raw only**
  (`https://raw.githubusercontent.com/...`) for now; other domains are a
  later decision.
- Anyone can publish: put an index + manifests in a GitHub repo and share
  the raw index URL. Example: `docs/examples/plugins/example-source/`.
- Install flow: preview → consent screen (permissions, declared network
  domains, trust, author, license) → install pinned to the previewed
  manifest SHA-256 and the exact permission set shown. External plugins are
  always forced to `community` trust, and external `osler.*` IDs are
  reserved and refused.
- Updates: same-permission updates apply automatically on check. An update
  that adds permissions (or changes the offline mode) parks as pending
  until the student explicitly approves the permission diff; refusing keeps
  the old version (or the student disables the plugin).
- Disable keeps data/settings/secrets. **Uninstall deletes the plugin's
  data, settings, secrets and webhooks permanently**, after an explicit
  warning and confirmation.

## Manifest schema (apiVersion 1)

Validate before publishing:

```bash
node scripts/validate-plugin-manifest.mjs manifest.json --index index.json
# or: npm run validate:plugin -- manifest.json --index index.json
```

Required shape (see the example manifest for a complete one):

- `id`: lowercase dot/dash/underscore, 3–128 chars. `version`: semver.
  `apiVersion`: `1`.
- `name`, `description`, and every action/page/setting label: non-empty
  English **and** Arabic (`{en, ar}`).
- `author`, `license`, `trust` (`first-party` | `reviewed` | `community`;
  external installs are forced to `community` regardless).
- `permissions`: subset of `content.read`, `content.readPaid`,
  `export.anki`, `export.content`, `import.content`, `plugin.data`,
  `plugin.settings`, `ui.action`, `ui.page`, `network.declared`,
  `webhooks.send`, `notifications.send`, `ai.provider`. Unknown
  permissions are refused.
- `networkDomains`: max 20 exact domains, requires `network.declared`.
  Declared domains are shown before install. There is **no Osler proxy**:
  plugin network goes direct from the client (or the maker's service).
- `offline.mode`: `online-only` | `cache` | `queue` | `crdt` (required).
- `storageQuotaBytes`: 0–1 MiB (default 256 KiB) for `plugin.data`.
- `contributes.actions[]`: `{id, slot, label, kind}`; slots are
  `question.actions`, `flashcard.actions`, `dashboard.widgets`,
  `navigation`, `settings.sections`, `command.palette`, `lesson.toolbar`,
  `admin.cohortTabs`. Requires `ui.action`. In this MVP the host renders
  question/flashcard actions (the Anki exporter is the reference action)
  and custom pages; other slots are declared in the contract for later
  host surfaces and are not claimed as rendered until they are.
- `contributes.pages[]`: `{id, path, label, description, blocks[]}` with
  declarative text/list/link blocks, host-rendered. Requires `ui.page`.
- `contributes.settings[]`: host-rendered fields (`text`, `number`,
  `boolean`, `select`, `secret`). Secrets are encrypted at rest and never
  returned; the UI only learns whether one is set.
- `contributes.exporters[]`, `contributes.webhookEvents[]` (subset of
  `plugin.installed`, `plugin.updated`, `plugin.enabled`,
  `plugin.disabled`, `plugin.action`, `anki.exported`,
  `content.published`, `user.registered`; requires `webhooks.send`).

## Source index schema

```json
{
  "version": 1,
  "plugins": [
    {
      "id": "com.example.study-timer",
      "version": "1.0.0",
      "manifestUrl": "https://raw.githubusercontent.com/you/repo/main/manifest.json",
      "sha256": "<sha256 of the manifest file bytes>"
    }
  ]
}
```

Max 200 entries, no duplicate IDs, manifest URLs GitHub-raw only. The
Worker fetches with size/time bounds, refuses redirects, and verifies the
SHA-256, ID and version before preview.

## Data, settings, content reads

- `plugin.data` is per-student, per-plugin key/value storage with the
  manifest quota (single value max 64 KiB). Account deletion removes
  plugin installs, data, webhooks, deliveries and sources.
- Bounded content read (`POST /v1/plugins/:pluginId/content`): max 10
  refs, 256 KiB response cap, requires an enabled install with
  `content.read`; paid content additionally requires `content.readPaid`
  and the student's own entitlement. This is deliberately not a bulk
  extraction path: no whole-bank dumping, rate/size limits apply, and
  out-of-scope items answer as missing.

## Webhooks (Tier 0)

The official Webhooks plugin (and any plugin with `webhooks.send`) can
register student-chosen HTTPS endpoints for its declared events. Payloads
carry minimal IDs/counts only. Deliveries are signed:
`x-osler-signature: sha256=<base64url HMAC(timestamp.body)>` with event,
delivery and timestamp headers; the secret is shown once and stored
encrypted. Retries: max 5 attempts, exponential backoff capped at 1h, then
dead; a webhook auto-disables after 10 failures. Students can test and
replay deliveries from Settings → Plugins.

Declared-domain rule: when a manifest declares `networkDomains`, webhook
URLs must be on those domains. The official Webhooks plugin declares no
domains because the destination is explicitly chosen by the student for
their own service; that exception is deliberate and documented here, not a
silent bypass for community plugins that declare domains.

## Security notes

- Plugin routes are session-only; API/MCP tokens do not reach them.
- Every mutating plugin/Anki operation is audit-logged.
- SSRF validation applies to source fetches and webhook URLs.
- A corrupt stored permission set binds to no permissions, never to all.
