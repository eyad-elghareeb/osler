---
name: osler-content-import
description: Import, backfill and publish Osler content — packs, bundles, manifests, qids, bulk R2 operations within budget. Use for content loading/backfill jobs, not authoring schemas (see osler-content-authoring).
---

# Content import & backfill

Canonical: `docs/content-pipeline.md`, `docs/bundle-backfill.md`,
`docs/bulk-ops-runbook.md`, `docs/rclone-direct-upload.md`,
`docs/demo-content.md`, `skills/osler-content-authoring`.

## Workflow

1. Validate before uploading: pack schemas, manifest/qid rules and the
   demo-content gate (`npm run test:demo-content`) are the contract.
   An empty or malformed pack must be hidden/rejected, never published
   as a broken card.
2. Upload in bounded batches. Bulk operations spend from an op ledger
   (free-tier-safe vs paid budgets in `docs/bulk-ops-runbook.md`);
   never run whole-bucket backfill/GC/regenerate-manifest in a loop
   or on a schedule.
3. Backfills are resumable and capped per pass: claim a slice, record
   progress, stop at the cap. A repeat pass over unchanged content
   should write ~nothing (diff before writing).
4. Regenerate manifests after structural changes
   (`npm run generate-manifests` locally; the admin/MCP path on a live
   instance) and verify counts: courses/nodes/links and per-pack
   question counts against the source archive.
5. Publish deliberately: draft vs published is an explicit choice;
   check cohort/semester scoping on publish (see
   `skills/osler-cohort-isolation`) — content published to the wrong
   scope is an isolation bug.
6. Verify as a student: open one real pack of each imported type,
   confirm questions/media load, and confirm a non-entitled account
   cannot fetch paid bytes.

## Pitfalls

- Renaming content folders changes pack uids and resets saved
  sessions/SRS state. Avoid bulk renames; if unavoidable, plan the
  uid migration explicitly.
- Search index refresh is a D1 write cost — diff per pack, cap rows
  per pass (`skills/osler-d1-efficiency`).
- Never import real student data into a test instance, or test
  content into production, to "check" an import.
