---
name: osler-plugin-authoring
description: Create, validate, publish, install, update or debug an Osler plugin (declarative manifest + signed webhooks). Use for any plugin manifest/source/consent/webhook/content-read task; points at the canonical contract in docs/plugins.md.
---

# Osler plugin authoring

Canonical contract: [`docs/plugins.md`](../../docs/plugins.md) — read it
first; it wins over this skill, and the Worker code
(`cloudflare/worker/src/plugin-platform.ts`, `plugins.ts`, `anki.ts`)
wins over both. Schemas: `docs/examples/plugins/manifest.schema.json`,
`docs/examples/plugins/index.schema.json`. Example:
`docs/examples/plugins/example-source/` (README + receiver.mjs).

## Rules that bite

- No plugin code runs in Osler. Declarative Tier 1 + webhook Tier 0 only.
  Do not promise declared-only surfaces: `export.content`,
  `import.content`, `notifications.send`, `ai.provider`; slots other
  than `settings.sections` (question/flashcard context is Anki-only);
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
# edit manifest.json (EN+AR, real domains, minimal permissions)
npm run plugin:pack -- my-plugin/manifest.json --index my-plugin/index.json \
  --manifest-url https://raw.githubusercontent.com/YOU/REPO/main/manifest.json
node scripts/validate-plugin-manifest.mjs my-plugin/manifest.json --index my-plugin/index.json
# push to GitHub; student adds the raw index URL in Settings -> Plugins
```

Re-pack after every manifest edit (sha256 = exact bytes) and bump
`version`; same-version changes/downgrades and any security-relevant
diff park for student approval. No local/sideload install exists.

## Verify before claiming done

Validator green on manifest+index; receiver verifies HMAC over
`<timestamp>.<rawBody>` (constant-time, stale-timestamp rejection);
consent card matches the manifest (permissions/domains/license/source);
test webhook + action deliver; update parks or applies as documented in
`docs/plugins.md` §Source index. Never touch `main`/production or the
live student instance for plugin testing — local/TEST only.
