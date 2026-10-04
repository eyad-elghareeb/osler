# rclone direct upload (large content) — first-class workflow

Staged upload (`content-staging/` → publish) doubles R2 ops and dies on
large trees under the free-plan subrequest cap. For anything large, upload
straight into `content-files/` with rclone, then adopt + manifest from the
admin panel (or MCP). All bulk steps are **admin only** — `content_admin`
tokens are refused server-side.

## 1. Upload with rclone

R2 credentials: Cloudflare dashboard → R2 → `osler-content` → S3 API tokens.
Configure an `osler` remote (`rclone config` → S3 → Cloudflare R2 endpoint),
then:

```bash
# Dry run first
rclone copy ./my-pack osler:osler-content/content-files/qbank/my-pack --dry-run
# Real upload (never delete remote extras with copy; use sync only deliberately)
rclone copy ./my-pack osler:osler-content/content-files/qbank/my-pack --transfers 8 --checkers 8 --progress
```

Rules:
- Destination MUST be under `content-files/<qbank|flashcard|osce|library|videos>/…`.
- Never upload into `content-staging/` (invisible until published) or
  `content-manifests/` (owned by the manifest writer).
- Keep `images/` / `media/` beside the data files; the adopt/manifest steps
  roll them up automatically.
- `isManagedOnly` instances refuse direct R2 writes — this workflow needs it OFF.

## 2. Verify → backfill → folder manifest

Admin panel → Content Studio → folder context menu (or prefix field):

1. **Verify** `POST /v1/admin/content/verify-prefix {prefix}` — read-only
   preflight: `{keys, dataFiles, imageFiles, adopted, sample}`. Zero
   `dataFiles` = wrong prefix, don't backfill.
2. **Backfill** `POST /v1/admin/content/backfill {prefix, limit:20}` —
   auto-loops (up to 60 runs for a folder) until `complete:true`. Adopts raw
   packs to managed `content_objects` with `status='published'`.
3. **Folder manifest** `POST /v1/admin/content/regenerate-manifest {prefix}` —
   incremental rebuild of just that subtree (never a full-category scan).
4. Confirm the content version stamp moved (`get_content_version` / admin
   dashboard) so student clients cache-bust.

## 3. MCP (agent) recipe — admin token only

`verify_prefix` → `backfill_folder {prefix, limit:20, maxRuns:5}` (re-call
until `complete:true`) → `regenerate_manifest_folder {prefix}` →
`get_content_version`. `backfill_folder` auto-loops inside one call; large
folders still need 2–3 calls. `content_admin` scope gets a hard refusal on
all three — mint an `admin` token from Settings → AI Agents.
