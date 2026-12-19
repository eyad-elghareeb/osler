# Bulk content workflow — worker-native file management

Staged upload (`content-staging/` → publish) doubles R2 ops and dies on
large trees under the subrequest cap. The worker now ships rclone-like
server-side operations, so large folders move through **one-button flows**
with no client bandwidth and no hand-looping. All bulk steps are
**admin only** — `content_admin` tokens are refused server-side.

## 1. Getting bytes into R2

- **First ingest (external machine → R2):** plain `rclone copy` straight
  into `content-files/` remains the fastest path:
  `rclone copy ./my-pack osler:osler-content/content-files/qbank/my-pack`.
  Destination MUST be under
  `content-files/<qbank|flashcard|osce|library|videos>/…` — never
  `content-staging/` (invisible until published) or `content-manifests/`
  (owned by the manifest writer). Keep `images/` / `media/` beside the
  data files.
- **Reorganizing inside R2:** use server-side `copy-prefix`
  (`POST /v1/admin/content/copy-prefix {from, to}`) — no download,
  cursor-resumed, manifests for both categories regenerate on completion.
  Copies are loose files: adopt the destination afterwards.
- `isManagedOnly` instances refuse direct R2 writes — these flows need it OFF.

## 2. One-shot folder adopt (replaces verify → backfill → manifest)

`POST /v1/admin/content/adopt-folder {prefix, limit:20}` does all three
server-side per run — verify-list, adopt via the shared core (identical
type inference, title override and sibling `images/` copy to the backfill
path), then a **scoped subtree manifest rebuild** (nested subpacks
included; other branches untouched). Re-call until `complete:true`:

Admin panel → Content Studio → folder “Backfill” (now one button), or MCP
`adopt_folder`. The response carries `verified` counts, `backfilled`,
`manifest` and `remaining` — an empty folder reports its listing instead
of a hollow success.

Legacy granular endpoints still exist: `verify-prefix` (read-only
preflight), `backfill` (adopt only), `regenerate-manifest {prefix}`
(folder manifest only).

## 3. MCP (agent) recipe — admin token only

`adopt_folder {prefix, limit:20}` until `complete:true`, then
`get_content_version` to confirm the stamp moved. Supporting tools:
`verify_prefix` (preflight), `backfill_folder` (adopt only, auto-loops),
`regenerate_manifest_folder` (folder manifest only), `copy_prefix`
(server-side copy with cursor resume). `content_admin` scope gets a hard
refusal on all of them — mint an `admin` token from Settings → AI Agents.

## 4. Running on Workers Free

Every bulk loop draws from **one per-invocation ledger** (`opBudget` /
`ledgerFrom` in `src/backfill-scope.ts`) and stops while headroom is left,
so the same code converges on Free (≈50 subrequests per invocation) and fast
on a paid plan (≈1000). The default budget is the free-safe **40**; a paid
instance sets `BULK_OP_BUDGET = "800"` in `wrangler.toml [vars]`. No other
tuning is needed — the loops, not the caller, size themselves.

Three rules the loops depend on, all covered by tests:

- **`listingPageCap`** — a keyspace walk may spend at most a quarter of the
  remaining ledger. Without it a walk eats the whole budget, advances its
  cursor past keys it never adopted, and the import **livelocks**: the next
  run rescans from the top forever.
- **Atomic pages** — `copy-prefix` shrinks its page size to fit the budget so
  a resume cursor never skips an unprocessed key. `copied` is therefore
  approximate; completion is the contract.
- **Truncation is reported, never silent** — a stopped copy says
  `assetsTruncated` / `complete:false`, so a half-copied pack can't
  masquerade as a published one (the failure that used to surface as images
  randomly 404ing for students).

## 5. Correcting a folder's displayed name (without moving anything)

A manifest node's title **is** its folder name — that is the content convention
(`scripts/generate-content-manifests.js`, the Worker's manifest builder, and the
same rule in the desktop app's content screen), and it is why a folder needs no
metadata file.

So a misspelled or abbreviated folder (`qbank/Opthalmo`, missing the `h`) has
only one obvious fix: rename the folder. **Do not, unless you accept the cost.**
Renaming moves every key, changes every node `uid`, and each reader's saved
sessions, SM-2 scheduling state, bookmarks and highlights are keyed by
path/uid — so all of it resets. On the `Opthalmo` tree that is 1,357 keys,
74 packs and 3,748 questions of history.

Instead, correct the **display name only**:

```ts
// cloudflare/worker/src/r2-keys.ts
export const CONTENT_TITLE_OVERRIDES: Readonly<Record<string, string>> = {
  "qbank/Opthalmo": "Ophthalmology",
};
```

Keyed by `category/<category-relative folder path>`, with no trailing slash —
never by `uid`, because a rename must not be able to invalidate the state it is
protecting. The same entry goes in `CONTENT_TITLE_OVERRIDES` in
`scripts/generate-content-manifests.js` (the local generator runs outside the
Worker and carries its own copy), and the path, the uid and every key stay
exactly as they are.

Because the generators read the table, the correction **survives** the next
`regenerate_manifest_folder` instead of reverting to the typo.

Applying it to a live instance does **not** mean editing the manifest by hand —
`update_published_content` refuses keys outside `content-files/`, so a
hand-written title is not an option. Run the folder-scoped regeneration and let
the generator write it:

```
regenerate_manifest_folder { prefix: "content-files/qbank/Opthalmo/" }
```

Re-run until `partial: false`; the `fileMeta` cache makes each pass cheaper and
the counts converge (2 runs on the last large folder). See the regeneration
invariants in `docs/bulk-ops-runbook.md` if it refuses to settle.

### These entries are per-instance data

An override describes one instance's content, so **comment the entry out in
`osler`** and keep it active only on the instance that needs it. `osler` is the
product/template and must never carry a folder name it does not have; a
self-hosted instance that does have `qbank/Opthalmo` adds its own entry.

This is the one deliberate difference between `osler` and `osler-mu61` in files
that are otherwise byte-identical, so `npm run check:instances` treats the two
generator files as *data-only divergent*: it compares them with the override
block elided (a code edit still fails the audit) and additionally requires the
block to actually differ (so the allowance cannot rot into covering nothing).
Adding an override to one instance without adding it to the other is a real
drift and will fail `check:instances`.

### Removing an override when it is no longer needed

This is a temporary, instance-specific data entry, so it is meant to be deleted
one day. Three things have to happen together, in this order:

1. **Move the keys first, and only if reader progress can survive it.** A rename
   moves every key, changes every uid, and each reader's saved sessions, SM-2
   state, bookmarks and highlights are keyed by path/uid — so all of it resets.
   Announce it, or expect the loss. If you cannot accept that, keep the override
   and stop here; it is the cheaper option and it is not doing any harm.
2. **Rename the folder** with `r2-rename-prefix`, `adopt_folder` the destination,
   and verify the manifest republishes from it.
3. **Then delete the entry** from `CONTENT_TITLE_OVERRIDES` in both
   `cloudflare/worker/src/r2-keys.ts` and `scripts/generate-content-manifests.js`
   and redeploy the Worker. Leaving it in place after the rename is harmless
   (it matches nothing), but it hides the fact that the folder is now correct, so
   remove it in the same change.

Never delete the entry *before* step 1: the typo becomes the display name again
immediately, because the folder is still misspelled.
