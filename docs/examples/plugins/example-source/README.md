# Example plugin source — study timer

A complete, copyable Osler plugin source: one declarative page, one
setting, a webhook action, and a signature-verifying receiver. The full
contract is [`../../plugins.md`](../../plugins.md); schemas are
[`../manifest.schema.json`](../manifest.schema.json) and
[`../index.schema.json`](../index.schema.json).

> The `manifestUrl` in `index.json` (`example/osler-plugins`) is
> **fictional** — this example cannot be installed as-is. Point it at
> your own repo (step 3) first. The `sha256` is real for the manifest
> bytes in this folder and changes with any edit.

## Copy → edit → publish → install → test

1. Copy this folder into your own GitHub repo (or scaffold fresh:
   `npm run plugin:init -- my-plugin --id com.example.my-plugin`).
2. Edit `manifest.json`: your `id` (not `osler.*`), name/description and
   every label in **English and Arabic**, `author`, `license`,
   `homepage`, and `networkDomains` (link/webhook hosts must be declared
   there). Delete permissions you do not use — consent shows them all,
   and declared-only ones (`export.content`, `import.content`,
   `notifications.send`, `ai.provider`) do nothing today.
3. After **every** manifest edit, re-pack (recomputes the SHA-256 of the
   exact bytes and upserts the index entry) and bump `version` for any
   content change — same-version changes and downgrades park for student
   approval instead of auto-applying:

   ```bash
   npm run plugin:pack -- manifest.json --index index.json \
     --manifest-url https://raw.githubusercontent.com/YOU/REPO/main/manifest.json
   node scripts/validate-plugin-manifest.mjs manifest.json --index index.json
   ```

4. Push to GitHub. Share the raw index URL:
   `https://raw.githubusercontent.com/YOU/REPO/main/index.json`.
   Sources are public GitHub-raw only; there is no local/sideload install,
   so each test iteration is edit → pack → push.
5. In Osler: Settings → Plugins & Anki → Sources → paste the index URL →
   Install → read the consent card → install. Open the timer page and
   press **Send a study-session event**.
6. Webhook test: expose `receiver.mjs` over public HTTPS (your host or a
   tunnel), add that URL under the plugin's Webhooks in Settings, copy
   the one-time secret, run `OSLER_WEBHOOK_SECRET=… node receiver.mjs`,
   press **Send test**, then the action button. The receiver verifies
   `sha256=<base64url HMAC-SHA256(secret, "<timestamp>.<rawBody>")>` in
   constant time and rejects timestamps older than 300 s.

## Honest limits of this example

- The `minutes` setting is stored per student but **nothing reads it**:
  a declarative plugin has no code in Osler, and your receiver cannot
  read settings/data (no token API). It demonstrates the field/consent
  surface only.
- `plugin.data` is deliberately not requested. It exists as a
  session-only KV API (`GET/PUT/DELETE /v1/plugins/:id/data/:key`), with
  no generic UI and no maker-side access.
- Actions render on the plugin's Settings card (`settings.sections`).
  Question/flashcard-context actions for community plugins do not exist
  yet; neither do dashboard/navigation/palette/toolbar/admin slots.
- `offline.mode` is `online-only` because cache/queue/crdt are labels
  with no engine behind them.
- Update: push a new version, then Settings → plugin → Check for
  updates. Security-relevant diffs park for approval (diff shown, keep
  old version available). Delete: disable keeps data/settings/webhooks;
  uninstall deletes them permanently. Removing the source disables the
  install until reinstall/uninstall.
