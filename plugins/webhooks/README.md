# Webhooks (`osler.webhooks`, official)

Send signed Osler events to your own service (n8n, a Telegram bot you
host, a script).

- `manifest.json` — the whole plugin: manifest-only, no `src/`. It is
  the installable package root and single source of truth (see
  `../README.md`). Its `webhookEvents` lists every event in
  `PLUGIN_EVENTS` (`cloudflare/worker/src/plugin-platform.ts`) — the
  folder guard fails if they drift.
- The delivery engine (signing, retries, replay) is host/Worker code,
  shared by every plugin that declares `webhooks.send`; a community
  plugin gets the same engine by declaring the same permission and
  events. `plugins/sample/receiver.mjs` is a copyable receiver.

Pack it like any plugin: `npm run plugin:pack -- plugins/webhooks --zip webhooks.zip`
(the `osler.*` id is reserved, so re-installing needs your own id).
