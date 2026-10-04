# Upload / Publish Production Readiness + Manifest / Conversion / Chapters Plan

> Draft plan — NO code changes yet. Asking for approval before acting.

## 0. Context / problem statement

Current flow (all in `cloudflare/worker/src/index.ts` + `upload-multipart.ts` + `publish-staged.ts` + `backfill-scope.ts`):

- Small files → `POST /v1/admin/content/upload-file` (base64 data-URI, 30 MB `readJsonLarge` cap, ~22 MB practical).
- Large files → `POST /upload-multipart` init → `PUT .../part` (8 MB parts, 64 MB body cap, 5 GiB object cap, 10k parts, 10 inflight/admin, 24h expiry) → `POST .../complete` → `propagateContentWrite()`.
- Staged → live via `POST /publish-staged` (`MAX_PUBLISH_PER_RUN=14`, 3 R2 ops/key, caller loops on `complete/remaining`).
- `r2-rename-prefix` (12/run), `r2-delete-prefix` (35/run), `discard-staged` (40/run), `gc-orphans` (30/run), backfill (8 files/run, `OP_BUDGET=800`, `limit` 1–40, folder-scoped via `parseBackfillScope`), `regenerate-manifest` (per-category or `all`, up to 10×1000 keys).
- Frontend: `admin-api.ts uploadFileSmart()` (threshold → base64 else multipart parallel PUTs, 3 attempts w/ backoff for 0/429/5xx only, abort on failure), `use-content-actions.ts` loops with `loopBoundedRun` + guard 150 runs.

Reported failure: large content "fails drastically every time with failed published and struggles" — consistent with:
1. Free-plan 50 subrequests/invocation — full-category regen past ~48 JSON files exceeds cap → `manifestStale:true`, partial publish batches surface as "failed published".
2. Many round-trips (14 publishes/run, 12 renames/run) × slow networks → timeouts / client gives up early.
3. Legacy `scripts/upload-content-to-r2.js` uses single-request `upload-file` only (no multipart) → large binaries fail.
4. Staging doubles R2 ops (stage then publish-copy-then-delete) vs direct write.

User's working alternative: `rclone` direct upload of the large folder → `backfill` → `generate manifest`.

## 1. Proposal A — backend upload/stage/publish optimization (production readiness)

Goal: make the rclone alternative first-class, and make staged publish not fail for large trees. No behavior change without approval.

**A1. Document + support rclone-direct workflow (recommended, lowest risk):**
- Add `docs/rclone-direct-upload.md`: endpoint config (R2 S3 API via `wrangler`/tokens), exact key layout (`content-files/<cat>/...`, never `content-staging/`), then Admin → Backfill (folder prefix) → Regenerate manifest (folder prefix, see §2).
- Add server guard: backfill + folder-manifest already tolerate keys written outside staging (they read `content-files/` directly) — verify + assert in tests.
- Optional: `POST /v1/admin/content/verify-prefix {prefix}` returning `{files, missingManifestEntries, unadopted}` so the user can confirm rclone upload before backfill (avoids blind runs).

**A2. Harden staged path (only if we keep it for large content):**
- Raise per-run budgets behind a `?limit=` clamp (publish 14→40, rename 12→30, delete 35→100) OR keep caps and fix UX: sticky progress bar + auto-loop with resume + per-key retry button (currently toast-only). Prefer UX fix over raising caps (caps exist for the 50-subrequest limit).
- Multipart UX: expose `uploadId` resume (list inflight, resume/abort UI), increase `MULTIPART_CONCURRENCY` check, surface part-level failures with retry instead of full abort.
- `upload-content-to-r2.js`: route through multipart path or deprecate with pointer to admin UI / rclone doc.
- Cron visibility: surface MPU sweep + scheduled publish status in admin (currently silent).

**A3. Production-readiness checklist:**
- `isManagedOnly(env)` gate audit (blocks direct-R2 routes when set — rclone workflow needs it OFF or a documented exception).
- Audit log coverage for rclone-adopted keys (backfill already writes D1 `status='published'`).
- Rate-limit / auth: confirm Bearer-only (no cookie) still holds for new endpoints.

**Decision needed (see Questions):** A1-only (docs + verify + folder manifest) vs A1+A2 (also staged-path UX/budget work).

## 2. Proposal B — folder-specific manifest rebuild

Current: `POST /v1/admin/content/regenerate-manifest` accepts per-category or `all` (`regenerateManifestForCategory()` pages ≤10×1000 keys, rolls `images/`+`media/` up, infers type). No folder scope, unlike backfill which has `parseBackfillScope()` (`content-files/<cat>/…/`, rejects `..`, `\`, bare root).

Plan (mirrors backfill):
- Reuse `parseBackfillScope()` (rename to generic `parseContentScope` or share) for a new `{prefix?}` body param on `regenerate-manifest`.
- Server: when `prefix` present, list only that subtree (`MAX_LIST_PAGES` bound), rebuild only affected manifest nodes via existing `updateManifestIncremental()` path; fall back to full-category regen if self-check finds drift (file on disk missing from manifest). Return `{scope, touched, complete, remaining}` with same loop-until-`complete` contract as backfill/publish.
- Frontend: `adminApi.regenerateManifest({category?, prefix?})` + `use-content-actions.ts` loop (same `limit:20`, 150-run guard pattern as backfill), prefix picker UI next to Backfill prefix input.
- Local parity: `scripts/generate-content-manifests.js` already walks all; add `--prefix <cat/path>` flag for symmetry (optional).
- Tests: extend `backfill-scope` tests → scope tests for manifest; add worker test for prefix regen vs full regen equivalence on a fixture bucket.

## 3. Proposal C — harden conversion layer + editor integration + delete-all chapters

Current (`content-studio/converters.ts`, pure sync, lossless-only):
- `convertOptionsFrom`: quiz↔bank, quiz/bank/written→mixed; else `[]`.
- `convertContent(from,to,body,{chapters})` → `quizToBank` (type change only) / `bankToQuiz` (flatten `passages[].questions` + flat `questions`, delete `passages`, EMQ sets kept) / `toMixed` (add missing `prompts`/`questions` empty section).
- `stripChapterRefs` deletes top `chapters` + every `chapter`/`chapterId` on questions/prompts/passages/sub-questions/EMQ stems. `sourceHasChapters` checks both levels. `convert-dialog.tsx` offers retain/remove toggle, preview `<details>` collapsed, confirm creates NEW pack via `createContent` (never mutates source).

Hardening gaps to fix:
1. `safeParse` swallows errors → `convertContent` on invalid JSON yields `{}` → creates empty pack. Fix: throw with position info, dialog shows error, confirm disabled.
2. No schema validation post-convert: duplicate ids (flattened passage + flat collisions), orphan `chapterId` refs (chapter declared top-level but no item uses it, or vice versa), EMQ `correct` out-of-range after move, `type` field drift. Fix: run existing `validateContent()` (worker `content-validation.ts`) on converted body in preview; show errors/warnings inline; block confirm on errors.
3. `bankToQuiz` passage-shell loss is silent for `passage.content` stems (clinical vignette text lives on the passage, not the sub-question). Fix: prepend `passage.content` to first sub-question or warn when non-empty passage content would be dropped (choose: warn + opt-in prepend — needs decision).
4. `toMixed` from `written` leaves `questions: []` which fails `mixed` validation (needs BOTH MCQ + prompts). Fix: create with `status=draft` + explicit "empty MCQ section — fill in Mixed editor" notice, or block with guidance.
5. Id re-stamping: converted pack reuses source item ids → colliding with future merges. Fix: optional `freshId`-style re-stamp (reuse `item-clipboard.ts` logic) with mapping table in summary.

Editor integration (currently convert lives only in Content Studio list flow):
- Add Convert entry point inside `content-editor.tsx` toolbar (next to Save/Validate): opens same `convert-dialog.tsx` with current `body` + `contentType`; on success navigate to new pack (existing `onConverted` path). No mutation of source — safe to add.
- Add inline chapter-strip affordance: reuse `stripChapterRefs` as "Remove all chapter refs" in editor (see below).

Delete-all chapters button (currently only per-row `removeChapter(i)` in `ChaptersEditor` `shared.tsx:1499`; only bulk removal is `BlocksPanel` gated on auto `Block N`):
- Add `ListToolbar`-adjacent "Clear all" button in `ChaptersEditor` (shared, so quiz/bank/written/mixed all get it): confirm dialog (destructive variant), calls `update([])` + strips per-item `chapter`/`chapterId` refs across questions/prompts/passages/EMQ stems (reuse `stripChapterRefs` logic client-side) so the modal filter disappears entirely (per converters.ts comment, leaving refs = no-op).
- Respect `readOnly`; honour i18n (new keys `admin.structured.clearChapters`, confirm copy) in BOTH `en`+`ar` same commit per AGENTS.md §13.
- Video `ChaptersEditor` (timestamp-based, `video-editor.tsx:441`) is separate — out of scope, no button there.

## 4. Proposal D — client: chapters collapsed by default in bank start-session modal

Current (`session-start-dialog.tsx:317-401`): chapters section always expanded grid (`max-h-48 overflow`), same for all types; selection defaults to all-selected (full pool). `isBank = bank|written|mixed` (`:98`).

Plan:
- Wrap chapters `<SectionItem>` body in existing `<AnimatedDisclosure>` (canonical per AGENTS.md Design System) or `<details>`; `defaultOpen = !isBank` (quiz stays expanded, bank/written/mixed collapsed). Header keeps `SectionLabel BookmarkCheck + title` + selected-count summary (`3/12 selected`) so collapsed state is informative.
- Keep select-all/clear + per-chapter checkbox behavior identical; `startDisabled` logic unchanged (empty = disabled).
- Persist collapse preference? No — stateless per open (dialog resets selection on `open` already, `:106-110`). Keep simple.
- i18n: no new keys needed (reuse existing `qbank.chapters.*`).
- Harness check: existing QBank harness recipe (memory #259) — assert `launch-chapters` grid hidden until disclosure opened for bank, visible by default for quiz.

## 5. Verification plan (all items)

- Worker: `npm test` in `cloudflare/worker` (note memory #260: comment out 3 `[[services]] EMAIL` lines in `wrangler.toml` locally, restore after) — upload-multipart / publish-staged / backfill-scope tests + new scope/manifest + converter tests.
- Frontend: `npx tsc --noEmit`, `npm run lint` on touched files, `npm run test:route-ready` (new UI must keep `<RouteReady/>` on route pages), real-browser harnesses in `C:\Users\Eyad\AppData\Local\Temp\opencode\*.mjs` (seed recipe memory #259; never seed walkthrough flags).
- Docs: rclone doc + this plan archived; AGENTS.md §13 i18n both-languages rule for every new key.

## 6. File touch list (estimated, pending approval)

- `cloudflare/worker/src/index.ts` (manifest prefix param, verify-prefix if approved), `backfill-scope.ts` (share scope parser), `upload-multipart.ts`/`publish-staged.ts` (only if A2 approved), `__tests__/*`.
- `scripts/generate-content-manifests.js` (`--prefix`), `scripts/upload-content-to-r2.js` (deprecate/route), `docs/rclone-direct-upload.md` (new).
- `src/components/osler/admin/admin-api.ts`, `content-studio/use-content-actions.ts` + studio UI (prefix inputs, progress/resume).
- `content-studio/converters.ts` (harden), `convert-dialog.tsx` (validation display), `content-editor.tsx` (Convert entry), `editors/structured/shared.tsx` (Clear-all button).
- `src/components/osler/session-start-dialog.tsx` (collapsed chapters for bank).
- `src/lib/osler/i18n/*.ts` (new keys en+ar).

---
*Awaiting user approval — no implementation started.*

## Addendum (approved scope refinement, 2026-10-04)

Per user review:
- **rclone upload supported by MCP for faster agent work:** added
  `verify_prefix`, `backfill_folder` (auto-loops up to `maxRuns` per call),
  `regenerate_manifest_folder` — all `requireAdmin`, all folder-scoped.
  Recipe: verify → backfill until `complete:true` → regenerate folder →
  `get_content_version`. Documented in `docs/rclone-direct-upload.md` and
  `mcp/instructions.ts`.
- **Autoloops + drastically improved UX:** `adminApi.backfillFolderAuto`
  (verify preflight → loop to complete → folder manifest, cancellable,
  per-run progress callback); `use-content-actions.backfill` rewritten on
  top of it (empty-folder early toast, run-count in truncated toast, folder
  manifest instead of full `all` rebuild).
- **Big bulk uploads gated to admin only:** unchanged server posture,
  now explicit — `upload-file`, `upload-multipart/*`, `r2-*`,
  `publish-staged`, `discard-staged`, `backfill`, `gc-orphans`,
  `regenerate-manifest`, `verify-prefix` all `require isAdmin`;
  `content_admin` gets 403. New MCP bulk tools likewise `requireAdmin`.
  Admin gets the direct-publish-like path (rclone → backfill → folder
  manifest); content_admin stays on draft → review → approve.
