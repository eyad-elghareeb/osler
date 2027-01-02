# MCP Server — AI-agent authoring & study assistant

Osler ships an MCP (Model Context Protocol) server on the same Cloudflare
Worker that serves the app (`POST /v1/mcp`, Streamable HTTP transport). It
lets every authenticated user connect AI agents (Claude Code, Claude
Desktop, Cursor, …) to the platform:

- **Students** get a study-assistant over their *own* data — planner,
  notes, questions (read-only), attempts and history — with anti-extraction
  sizing baked in. No admin role is needed; a student mints their token
  themselves in **Settings → AI agents**.
- **Content admins** connect agents to author content: parse source
  material into packages, upload everything in one batch, run server-side
  validation, and submit work for review.
- **Site admins** additionally hold the unrestricted tier (publish, delete,
  config, observability).

## Scope tiers

Every scope — including the authoring ones — also sees the full
**student suite** (owner-bound to the token's own data), so an authoring
agent can still read the operator's own planner/notes without a second
token. Higher tiers are additive on top of that baseline. The suite's
published-content reads (`content_search`, `search_published_questions`,
`question_read`) obey the same cohort confinement as the authoring tools:
a cohort-bound staff token acting in a batch it merely belongs to (its
grant sits elsewhere) is refused, and a `student`-scope token is treated
as a student even when the account holds a staff role — paid-pack bypass
and `question_read` reveal ride the token's scope, never the role.

### `student` — self-service, owner-bound

| Student token can | Student token cannot |
|---|---|
| read + write the owner's own synced study data through the worker's real sync merge | see any other user's data |
| `tracker_summary` / `tracker_organize` (bulk lane moves, status/due/subject/field edits, checklist ticks, row→card promotion, delete with tombstone cascade) | publish, author, or edit platform content |
| `notes_search`, `attempt_summary` (own sessions: accuracy, mode, duration) | see exams or any attempt payloads beyond aggregates |
| `content_search` (manifest indexes: titles/paths/counts only) | download pack bodies or explanations en masse |
| `question_read` (one pack, 2 stems per call, ≤5; answers/explanations redacted until `reveal: true` for an already-made attempt) | |

Anti-piracy is **structural, not permission-based**: no tool will dump a
pack body by any means; extraction is slow by construction (sizing, not
gating); exams never appear (they are not served through the content
routes at all); and MCP subrequests share the worker's subrequest
counter, so a runaway agent hits the real edge limit.

### `content_admin` (default) — authoring surface

| content_admin token can | content_admin token cannot |
|---|---|
| create drafts, write bodies, upload assets | publish / approve |
| bulk create / edit / submit / read (per-item ownership) | reject / schedule / unpublish |
| bulk validate (with counts), duplicate, rename, re-path | read the audit trail / analytics, or edit config |
| inspect all managed content (read-only) | edit or delete others' content |
| edit, submit, and delete own non-published objects | touch users, stats, sessions |
| submit own drafts to the review queue | |

A submitted pack's pending copy is a snapshot. An author editing their own
submission while it is under review moves that snapshot with the draft, in the
same call; if the snapshot cannot be written the call fails with a reason rather
than leaving the reviewer on an older candidate.

Submitted packs land in `status = "pending"` and must be approved by an admin
(role `admin`) through the web admin panel's review queue before students see
anything — **for a content_admin-scoped token**. Prefer the bulk siblings
(`bulk_create_content_packs`, `bulk_update_draft_bodies`,
`bulk_submit_for_review`, `bulk_get_content_objects`, `bulk_validate`,
`duplicate_content_object`, `bulk_set_titles`, `bulk_set_target_paths`,
`bulk_delete_content_objects`) for multi-pack work:
one round-trip, same per-item ownership rules, and a single bad item fails
inline without aborting the batch. Bulk delete parks for human approval,
with the token bound to the exact id set.

### Cohort/semester scoping (all staff tiers)

Staff tokens are bound to batches by `staff_grants`, and a grant may bind to
one semester of the batch (`grant_staff` `semesterId`). Only a global instance
admin holds `admin` scope; a batch_admin's token is `content_admin` scope
confined to their batches (or their one semester), with publish rights inside
them, and a content_admin authors only in theirs. Call `list_cohorts` first: it returns
your batches, their semesters, your grants and the active cohort/semester
(`/c/<batch>/s/<semester>/v1/mcp` names them). Lists never widen past your
batches and by-id reads in another batch are refused. New drafts/packs stamp
the active cohort and semester, or a validated `semesterId` inside that
cohort. People/invites/access tools filter to the actor's batches;
`create_semester`, `list_staff_grants`, `grant_staff` and
`revoke_staff_grant` mirror the panel, strictly downward — except
global grants: `grant_staff` mints cohort-bound grants only
(`instance_admin` and null-cohort grants are panel-deliberate, so a
stolen token cannot mint a successor) and `revoke_staff_grant`
cannot revoke an instance-admin grant. Ticket triage (`list_tickets` / `get_ticket` / `update_ticket`) answers
for the batches the token's owner manages — the batch stamped on the
support thread at filing — and published-content deletion follows publish
rights in the row's batch. Config, audit and analytics remain
instance-only.

### Batch workspace: parity and isolation matrix (Phase 1)

The workspace rule is one equation on every surface: **agent permission
= admin permission ∩ token scope ∩ allowed (batch, semester) slice ∩
item ownership**. The seam binds the workspace before any route runs.
Two selections are tracked separately:

- **Explicit** — the workspace was selected, not guessed: named by
  `/c/<batch>/…` or `?cohort=<batch>`, the session's active batch when a
  grant covers it, or a single grant batch pathless (unambiguous). A
  multi-grant holder pathless and a global/legacy identity's home/active
  batch are **not** explicit. Every mutating MCP tool except own-data
  student writes (`sync_write`, `tracker_organize`) requires an explicit
  workspace — one central gate in the dispatcher (a JSON-RPC batch
  containing a pathless write refuses whole, before any entry runs), the
  same gate on the admin-assistant confirm path, and proposal tokens
  bound to the (batch, semester) they were minted in. A seam-bound
  request missing the explicit flag fails closed.
- **Named** — the batch was named in the URL. A named workspace confines
  even a super admin: content/exam/ticket/people lists, by-id reads and
  writes, and body cohort ids stay inside that batch. Pathless is the
  explicitly separate instance/global **read** door; pathless global
  writes refuse instead of landing in a home/shared fallback.
- **Named semester** — `/c/<batch>/s/<semester>/v1/mcp` confines the
  same tools one slice down (content shelf/overview, tickets, users,
  invites, grants, access approval, exam pairs): batch-wide rows stay
  in the batch workspace, a sibling or batch-wide body `semesterId`
  refuses, and an absent one lands in the named semester where the
  tool defaults to the workspace. Naming only the batch never slices
  by the caller's own semester pointer, and never widens a
  semester-bound token to the whole batch — the named pair intersects
  the token's pairs.

Selectors refuse rather than guess: `/c/<batch>` combined with a
different `?cohort=` (including `all`) is `cohort_conflict`; a blank,
malformed, or phantom (not in the cohorts registry, not grant-covered)
selector is `cohort_unknown`. A named semester is registry-checked the
same way (`semester_forbidden` unless it exists under the named batch
or the caller's grant/membership/history proves that slice; `shared`
and `default` get no exemption), and a present-but-unusable path
segment refuses instead of reading as pathless/batch-wide. `?cohort=all` stays a cross-batch read
view: authoring writes under it refuse (`workspace_required`), by-id
target writes whose row names its batch keep the established staff-view
semantics, and instance/people writes (cohort creation, config, billing,
tokens, AI caps, users, grants, invites, tickets) need no workspace —
the first-cohort/config chicken-and-egg stays solvable. The panel
transport strips `cohort=all` on mutations so the seam rule and the UI
agree. Admin responses echo honestly in `x-osler-cohort`:
workspace-bound and named-confined people/access writes claim their
batch (announcements POST and question-flag status/recompute included;
question-flag settings stay `instance`), truly instance writes echo
`instance`, target writes under `all` echo `all`, and confined reads
(tickets, access/semester requests, entitlements, billing access,
badges, question flags) echo the named batch or `all` pathless.

Named confinement is enforced, not just defaulted: a body cohort id
outside the named batch refuses on both surfaces — MCP `list_users`
(body `cohortId` may narrow the pathless door, never override a named
workspace), get/update/revoke-user (accounts in the named batch only),
invite mint/revoke, `grant_staff`/`revoke_staff_grant` (the
null/global spelling included), `create_semester`, access-request
decide, and the panel twins plus entitlement grant/revoke and the
paid-access view. Panel tickets, badges, access/semester queues,
entitlements, users (guest rows hide in a named workspace — guest
presence has no cohort stamp) and the staff-grants list (global rows
only on the pathless/all door) all answer for the named batch alone;
the registry stays the switcher door and stats/overview confine to
the named batch (the overview drops its instance user total there).
General AI/System tools — `read_config`/`update_config` (AI settings
ride the config), `get_audit_trail`, `get_analytics_overview`,
`get_js_errors`, `list_publish_batches`/`undo_publish_batch` — are
super-admin instance-door only: they refuse a cohort-admin token and
refuse even a super admin in a named batch workspace, as do the panel
AI/System routes (`instance_door_required`, echo `instance`). Access approval
with no body/request cohort lands in the selected workspace, never
the config default. A NULL/blank content `cohort_id` is the default
cohort on every surface (by-id, lists, shelf/overview, badges), and
panel by-id content byte actions rebind to the row's own
(batch, semester) prefix, so pathless/`?cohort=all` draft, unpublish
and delete act on the row batch's bytes, not the caller's home
prefix.

The legacy global `content_admin` tier (null-cohort grant / `user_scopes`
row) is represented distinctly (`isGlobalAuthor`): author tier in every
explicitly named workspace, publish tier nowhere, pathless writes
refused. Raw/R2 whole-tree surfaces — curriculum write, live hotfix,
copy/backfill/adopt, manifest rebuilds, article metadata, review
weight — require whole-batch publish rights; a semester-bound
batch_admin refuses there even inside their semester. Duplicating a pack
preserves its semester slice, and hotfix owner healing only syncs an
owner inside the caller's slice. `create_exam`/`create_invite` with no
cohort named default to the selected workspace, never the literal
`default` batch. By-id content tools answer out-of-slice ids exactly
like missing ones ("Content object not found") — no existence oracle
naming the owning batch/semester.

| Admin capability | Panel | MCP | Slice rule |
|---|---|---|---|
| Content author/review/publish/delete | yes | yes | own-in-author-slice ∪ publish slice; semester pair excludes sibling + batch-wide |
| Review queue / search / overview counts | yes | yes | same shelf predicate as the content list |
| Exams + grading | yes | yes | publish pairs via the exam admin routes |
| People / invites / access requests | yes | yes (batch_admin+) | manage pairs; appoint only from inside the slice |
| Staff grants / semesters | yes | yes, downward only | never wider than the grantor |
| Tickets | yes | yes (batch_admin+) | reporter's batch/semester |
| Curriculum | yes | yes | whole-batch publish tier (semester grant refuses) |
| Config / audit / analytics | instance only | admin scope only | never a batch token |
| Announcements, paid entitlements, push, question flags, D1 question banks, social cards, cohort creation | yes | **not yet** | next parity phase; must reuse the panel service layer + pair predicates |
| Create/promote instance admin, secrets, deploy/migrations, raw SQL/R2 | panel-deliberate / never | never | by design |

Known gaps, in the order they should close:

1. **Token binding (closed 2026-12-29).** A token may be confined at
   mint (Settings → AI Agents) to one cohort, optionally one semester,
   and/or capability groups (`read`, `content`, `exams`, `people`,
   `paid`, `announcements`, `push`, `flags`, `banks`, `social`,
   `cohorts`, `system`; migration 0077). Binding only subtracts:
   effective permission is admin ∩ token scope ∩ binding ∩ named
   workspace, tools outside the groups are not listed, another
   batch's workspace refuses, and a bound instance-admin token loses
   instance reach. Unbound legacy tokens keep the owner's scope.
2. **Human approval outside the agent (closed 2026-12-29).**
   Destructive/publish/send tools (`delete_*`, `publish_content`,
   `approve_content`, `unpublish_content`, hotfixes incl.
   `set_review_weight`, `create_content_pack` /
   `bulk_create_content_packs` with `publishImmediately`,
   `adopt_folder` / `backfill_folder`,
   `smart_update_manifest` / `regenerate_manifest_folder` (a manifest
   rebuild publishes loose files), `copy_prefix` with `overwrite`,
   `curriculum_write`, `create_exam` (starts active + push),
   `update_exam`, `exam_action` close/release/delete, `import_grades`,
   `grade_attempt`, `undo_publish_batch`, announcement publish and
   live edits of a published announcement, `send_push`, opening or
   live-editing a question bank, publishing or live-editing a bank
   question, `set_folder_icon`, `update_article_metadata`,
   `update_question_flag_settings`, `set_paid_pack`) and `update_config`
   (the config names the hosts stored instance/student AI keys are
   sent to — custom-provider `baseUrl`s and `gatewayUrl`s — so a
   system token must not repoint them alone; its approval summary
   names the changed sections and any key-routing origin/model
   changes, and the audit row records the host changes) park a pending
   `mcp_approvals` row and refuse with its id; a human approves in
   Settings → AI Agents with a web session (the token can never
   approve itself), then the agent re-calls with the same arguments
   plus `approvalId`. Args-hash mismatch, another token, replay,
   rejection and 24h expiry all refuse. `confirm`/`continueToken`
   authorize nothing. The parked slice is the resolved target's
   (row/bank/announcement cohort), else the named workspace, token
   binding, explicit argument, or the explicitly selected default
   workspace — so an approval cannot be spent after the default
   workspace switches batch, and the batch that owns the act is the
   batch whose admins can decide it. Summaries carry the payload or
   diff being approved (push/announcement bodies, grade scores and
   feedback, patch ops, pack titles), not just ids and char counts.
3. **Audit dimensions.** Audit rows carry actor/action/target/detail
   but no cohort/semester/token/result columns, denied MCP attempts
   are not logged, and audit write failures are swallowed. Next step:
   add the columns (or a structured detail contract), log refusals in
   the dispatcher, and surface audit failure on destructive tools.
4. **Legacy global tiers.** A legacy `user_scopes` content_admin or a
   null-cohort grant is still global by construction. It no longer
   authors pathless over MCP (it must name a workspace), but naming
   any batch still works. Closing this is a data migration to
   cohort-bound grants, not a code gate.
5. **Enumeration elsewhere.** Content by-id is indistinguishable;
   some panel by-id routes still answer 403 vs 404 distinctly.
6. **Publish batches carry no cohort column.** `list_publish_batches` /
   undo cannot be confined by row to a named workspace; undo bytes are
   confined by the workspace bucket prefix, but the batch list itself
   remains an instance-door surface for admin scope.

### `admin` — unrestricted (trusted agents only)

A site admin can also mint an **admin**-scoped token from the admin panel.
That's a materially different trust level: `publish_content`,
`approve_content`, `reject_content`, `unpublish_content`,
`delete_content_object`, `update_published_content`, and `update_config` are
all real MCP tools — but the destructive/publish/config ones park for
human approval outside the agent (above), so an admin-scoped token
alone cannot approve and publish its own submissions, delete content,
or rewrite the site config (including the AI provider hosts stored
keys are sent to) without a human approving that exact call in
Settings → AI Agents. Admin scope additionally unlocks observability tools
(`get_analytics_overview`, `get_js_errors`) mirroring the admin analytics
dashboard, plus review-triage bulk tools (`bulk_approve_content`,
`bulk_reject_content` with per-item reasons) and `get_object_diff`
(draft/pending/published side by side). Authoring/admin tooling also covers
curriculum: `curriculum_read` (normalize + summarize
`_osler.curriculum.json` — lesson tree, counts) and `curriculum_write`
(replace the tree with a validated normalized one through the same single
R2 write path every curriculum surface uses, audited). Both are available
to `content_admin` and `admin`. Only mint admin scope for an agent you'd trust with direct
production write access; use the default content_admin scope for anything
you want a human to review first.

Tokens are minted three ways, all ending in the same revocable list
(**Settings → AI agents**): self-service `/v1/account/mcp-tokens`
(list/mint/revoke, any signed-in user — the server forces a plain user's
scope to `student`), the admin panel `/v1/mcp/token` route (mint any scope
the role allows), and OAuth dynamic registration (below).

## Setup

1. Apply the migration: `npm run db:migrate` (in `cloudflare/worker/`).
2. Deploy the worker: `npm run deploy:worker`.
3. Connect your client (OAuth below — recommended — or a manual token from **Settings → AI Agents**).

### Claude (web & desktop) — OAuth, no token copying

1. In Claude: **Settings → Connectors → Add custom connector** (desktop:
   **Settings → Connectors → Browse connectors → Add custom connector**).
2. Paste the MCP endpoint URL: `https://<worker-host>/v1/mcp`.
3. A browser window opens asking you to sign in to your Osler site and
   approve the client. Approve — you're connected.

Under the hood the client discovers the OAuth metadata automatically
(`/.well-known/oauth-authorization-server`), registers itself (dynamic
client registration, PKCE S256), and exchanges the authorization code for
a token whose scope you pick on the consent page (`/mcp-authorize` in the
student app shell; `/admin/mcp-authorize` remains as a wrapper for staff
deep links): **Student** (any signed-in user — a plain account is locked
to this tier physically), **Content authoring** (`content_admin`, the
default for staff — capped at the authoring surface above) or **Full
admin** (`admin` — the unrestricted tier, gated behind the same
admin-only tools as a manual admin token). The worker enforces the grant
matrix server-side: a plain user can only ever grant `student`
(downgraded automatically, with an audit record), a `content_admin`
approver can only grant `content_admin`, and only an `admin` approver is
offered the full-admin option — privilege can never escalate through
OAuth. A demoted admin's previously granted admin OAuth grants are
invalidated at token exchange. That token is an ordinary row in
**Settings → AI agents** — visible, renameable by re-minting, and
revocable like any manual token; audit actions
`mcp_oauth_authorize` / `mcp_oauth_token_grant` record who approved what
(including the granted scope).

### Cursor / generic clients

```json
{
  "mcpServers": {
    "osler-admin": {
      "url": "https://<worker-host>/v1/mcp",
      "headers": { "Authorization": "Bearer osler_mcp_..." }
    }
  }
}
```

Cursor and other OAuth-aware clients can also just take the URL — leave the
headers empty and complete the browser sign-in when prompted.

### Manual token (any client)

Any signed-in user can mint a token on themselves in
**Settings → AI agents** (a student session always gets the `student`
scope — the server forces it; staff pick a tier). Staff mint lower tiers
the same way from the admin panel's AI Agents section (optionally with an
expiry), then:

#### Claude Code

```bash
claude mcp add --transport http osler-admin https://<worker-host>/v1/mcp \
  --header "Authorization: Bearer osler_mcp_..."
```

### Cursor / generic clients

```json
{
  "mcpServers": {
    "osler-admin": {
      "url": "https://<worker-host>/v1/mcp",
      "headers": { "Authorization": "Bearer osler_mcp_..." }
    }
  }
}
```

### Codex (OpenAI)

In Codex: **Settings → Connect to a custom MCP**. Field by field:

| GUI field | What to enter |
|---|---|
| **Name** | Anything, e.g. `osler-demo` (shown in the tools list) |
| **Type** | **Streamable HTTP** (not STDIO — the server is remote) |
| **URL** | `https://<worker-host>/v1/mcp` |
| **Bearer token env var** | The *name* of an environment variable that holds your `osler_mcp_…` token, e.g. `OSLER_MCP_TOKEN` — never paste the token itself here |
| **Headers** | Leave empty (the bearer field supplies auth) |
| **Headers from environment variables** | Leave empty (optional escape hatch for extra headers without hardcoding them) |

Save, then create the variable with the token you copied from
**Settings → AI Agents** and fully restart Codex (env vars are only read at
process start):

```powershell
setx OSLER_MCP_TOKEN "osler_mcp_..."
```

Equivalent `~/.codex/config.toml` if you prefer editing the file directly:

```toml
[mcp_servers.osler-admin]
url = "https://<worker-host>/v1/mcp"
bearer_token_env_var = "OSLER_MCP_TOKEN"
```

## Tools

Every tool's schema is closed (`additionalProperties: false` in `tools/list`): an argument the schema does not name refuses by name instead of being ignored while the call answers ok doing something else. The refusal is known before anything runs, so in a JSON-RPC batch it refuses the whole batch — earlier entries do not execute. The admin assistant shares this catalogue and refuses the same way before a write proposal is signed.

**Student suite — every scope sees it (owner-bound to the token's own data):**

| Tool | Purpose |
|---|---|
| `sync_state` / `sync_read` | Read the owner's own synced study data through the worker's real sync merge (`getDocumentsBatch`) — per-kind incremental tokens, 409s carry the server `updatedAt` |
| `sync_write` | Write the owner's own data through the real merge path (`applySyncPush`) — concurrent device writes surface as recoverable `SyncPushError`, never clobbered. A completed session record cannot be created, completed or retargeted here — attempt history is the app's to write, since it is what unlocks `question_read` answer reveal |
| `tracker_summary` | Planner overview: boards with their grouping, the lanes that grouping produces, per-lane card counts, and the cards themselves (id, title, status, due date, lane, checklist progress) |
| `tracker_organize` | Bulk planner edits: move between lanes / set status / set due date / set subject / set field value / rename / notes / tick a checklist row / promote a row to its own card / delete (tombstone cascade), pushed through the sync write path |
| `notes_search` | Full-text search over the owner's own notes |
| `content_search` | Content catalog search over manifest indexes — titles, paths, counts; never bodies |
| `search_published_questions` | Full-text search over published study content through the instance's own search index — the one the app's search box uses: question stems/options/explanations/tags, flashcard fronts, OSCE station titles and tasks. Each hit carries `kind` and `opens`, because a card or a station lands on its deck rather than on a page of its own. Answer sides are never indexed. Typo-tolerant, one snippet per hit, ≤20 hits per call, published manifests only. Reports `built`/`stale` so "not indexed yet" never reads as "not published" |
| `question_read` | Read up to 5 stems of ONE pack (`2` default per call); `correct`/`explanation` redacted unless `reveal: true`, and reveal only reflects what the owner already attempted |
| `attempt_summary` | The owner's own session history: accuracy, tutor/timed mode, duration; per-attempt rows + aggregates |

### The planner's record model

The study planner is not a free-form lane board, and the MCP tools speak the
app's own model (`src/lib/osler/tracker/`):

- A **board** (`bd-…`) carries a grouping (`prefs.groupBy`: `status`,
  `subject`, `due`, or `field:<fieldId>`), its subjects and its custom
  fields.
- A **card** (`it-…`) carries a `status` (`not_started` / `in_progress` /
  `done`), ONE `dueDate` (`YYYY-MM-DD`), an optional `subjectId`, its
  `fieldValues`, a fractional `order`, and its checklist rows (`todos[]` —
  rows live *inside* the card, they are not separate cards).
- **Lanes are derived** from the board's grouping — a card has no lane field
  of its own. `tracker_summary` reports the lane keys
  (`status:done`, `subject:<id>`, `due:week`, `field:<fieldId>:<optionId>`)
  and `tracker_organize` moves a card with exactly that key; a lane that does
  not match the board's grouping is refused with a reason rather than
  silently ignored.
- Dropping a card into a status lane keeps the app's drag semantics (→ Done
  ticks every checklist row, → Not started unticks them), while `setStatus`
  changes the status alone.

Authoring surface (default `content_admin` scope):

| Tool | Purpose |
|---|---|
| `get_instance_overview` | Orient a session: scope, content counts by status + engine, pending total, content version |
| `list_folder_icons` | The curated folder-icon set (semantic names + what each is for) and the icons currently assigned to folders |
| `set_folder_icon` | Assign or clear one folder's icon by name, then rebuild that category's manifest so students see it. Human approval required (instance config + manifest publish) |
| `list_content_objects` | List objects, filterable by status / engine type / language / title, paginated |
| `search_content` | Title search with engine / status (incl. rejected) / language / limit filters |
| `get_content_object` | Fetch one object with its body, or one `jsonPointer` slice of a JSON body (valid JSON, plus `updatedAt` for the follow-up patch) |
| `bulk_get_content_objects` | Fetch up to 50 objects by id, one bad id fails inline; one `jsonPointer` sweeps all of them for a single field |
| `create_content_draft` | Create an empty draft (prefer the batch tool for new packs) |
| `create_content_pack` | **Batch:** draft + body (≤2 MB, inline or `bodyUploadId`) + up to 50 assets + optional validation + optional submit/publish |
| `bulk_create_content_packs` | Up to 10 packs per call, one bad pack fails inline |
| `update_draft_body` | Replace a draft's body (≤2 MB, inline or `bodyUploadId`) |
| `patch_draft_body` | Surgical draft edit: JSON-pointer `set`/`remove` or unique find/`replace` ops, indentation preserved, `expectedUpdatedAt` REQUIRED, `dryRun` to preview. Writes through the same path as `update_draft_body` |
| `bulk_update_draft_bodies` | Up to 20 bodies per call, one bad item fails inline |
| `stage_upload` / `list_uploads` / `delete_upload` | Stage a file for later use as a body or an asset; list and remove staged files |
| `bulk_set_titles` / `bulk_set_target_paths` | Rename / re-path up to 20 packs per call |
| `upload_asset` / `delete_asset` | Manage one pack asset each (data URI, text, or a staged upload) |
| `validate_content` | Server-side schema validation (all 8 engine types), inline, staged, or stored |
| `bulk_validate` | Validate up to 20 stored drafts with per-pack content counts |
| `duplicate_content_object` | Remix any readable pack into your own new draft. Your own packs clone body + draft assets; another author's published pack clones the published body alone — its unpublished draft and draft assets stay with the author |
| `submit_for_review` / `bulk_submit_for_review` | Draft(s) → pending approval queue (up to 20 in bulk). Editing a pack that is already pending is allowed for its author: the edit writes the draft AND the review candidate in the same call (`duringReview: true`), so a reviewer never approves a candidate that differs from what the author submitted |
| `get_object_diff` | Draft vs pending vs published side by side (capped per slot, `maxChars: 0` for full text). Draft/pending slots are owner-or-admin; another authoring token diffing a published pack sees the published slot alone |
| `list_review_queue` | Pending (or rejected) items awaiting triage |
| `parse_pdf` | Extract page-by-page text from an inline PDF (base64, ≤20 MB) |
| `parse_qbank_pdf` | Parse an exam PDF into a draft `{ questions }` + warnings |
| `parse_written_pdf` | Parse a written-exam PDF into a draft `{ prompts }` + warnings |
| `read_content_file` | Read a student-facing file or manifest (+ `bodySha1` for the hotfix guard; optional `jsonPointer` slice for token-cheap reads of big JSON) |
| `list_content_files` | Browse `content-files/` keys (or `content-manifests/` with that prefix) |
| `get_content_manifest` | Fetch a category manifest tree |
| `get_article_details` | Library article body + sidecar metadata |
| `get_content_version` | Current cache-buster stamp |

**People, access and batch recovery (admin only):**

| Tool | Purpose |
|---|---|
| `list_users` / `get_user` | Accounts with the panel's filters, and one account in full (profile, password/key/verification flags, live sessions, recent content) |
| `update_user` | Display name, cohort, or role — role limited to `student` / `content_admin`. Cannot create an admin, promote to admin, or change an existing admin's role; cannot demote the caller. Audited from → to |
| `revoke_user_sessions` | Sign an account out everywhere (sessions + refresh tokens + MCP/api tokens) |
| `list_invites` / `create_invite` / `revoke_invite` | Invite metadata; mint a code returned exactly once (cohort, note, uses, expiry); stop one. An invite never carries a role |
| `list_access_requests` / `decide_access_request` | Close a join request; approving mints a single-use invite and returns its code once |
| `list_publish_batches` | The last 20 batches, or one batch's files with the etag it published and whether a backup exists |
| `undo_publish_batch` | Restore what a batch overwrote, delete what it created, report what changed since as a conflict. Human approval required, partial runs stay open, manifests and the index rebuilt for the touched categories, refused in managed-only mode |

Three rules hold this suite together. It is `admin` scope only. Every mutating
tool re-reads the caller's role from the database and refuses if it is no longer
`admin`, so a demotion lands before the next write rather than after it. And the
role model is enforced, not approximated: no MCP tool can create an admin,
promote anyone to admin, or change an existing admin's role — those stay in the
panel, because a stolen admin token must not be able to mint successors or lock
the real admins out. An invite cannot carry a role either, so minting one cannot
create an admin by the side door.

Admin-only tools (`admin` scope): `publish_content`, `approve_content` / `bulk_approve_content`, `reject_content` / `bulk_reject_content` (per-item reasons), `unpublish_content`, `delete_content_object` / `bulk_delete_content_objects` (human approval), `update_published_content` (whole-body hotfix; the `bodySha1` concurrency guard is REQUIRED — read the file with `read_content_file` first and pass its `bodySha1` back as `expectedCurrentBody`), `patch_published_content` (surgical hotfix: JSON-pointer set/remove or unique find/replace instead of re-uploading the body; same required sha, and pointer ops refuse serializations the patcher cannot regenerate byte-exactly — fall back to replace ops there), both hotfix tools accept `silent: true` to skip the student "questions changed" alert (default: notify when edited questions are detected), `update_article_metadata`, `smart_update_manifest`, `read_config` / `update_config` (≤1 MB, human approval), `get_audit_trail`, `get_analytics_overview`, `get_js_errors`, `list_tickets` / `get_ticket` / `update_ticket` (support-ticket triage: read → fix → reply/resolve with version-guarded updates; the reply is mirrored into the student's support thread and a retried identical reply dedupes by content, while a failed mirror is reported as `threadSynced:false` with a warning instead of passing silently).

### Bulk folders, offline bundles, and the rclone path

| Tool | Purpose |
|---|---|
| `export_content_packs` | Export up to 10 packs as an offline-editable bundle (id, type, title, language, target path, published key, `updatedAt` token, body). Your own packs export the draft body (and, with `includeImages`, their `images/`/`media/` as data URIs); another author's published pack exports the published body alone |
| `import_content_packs` | Re-upload that bundle (max 10): updates packs matched by id (preferred) or published key, creates the rest. Validates before writing, a stale `expectedUpdatedAt` refuses per item, `dryRun` previews. Drafts only |
| `download_folder` | A whole `content-files/` folder as `{ key, contentType, size, dataUri }` entries, bounded at 200 files / 15 MB per call; excess and unreadable files are reported as skipped. `content-staging/` (the pre-publish tree) is admin scope only, as on the HTTP routes |
| `sync_draft_from_published` | Copy a live student file's bytes into the draft slot, for a draft that fell behind its own publish. Live → draft only |
| `verify_prefix` | **Admin.** Read-only preflight for the rclone-first path: what actually landed under one folder (data files, images, adopted count, sample keys) |
| `backfill_folder` | **Admin.** Adopt raw `content-files/` packs from an rclone-uploaded folder into managed objects, copying sibling images; auto-loops up to `maxRuns` inside one call |
| `adopt_folder` | **Admin.** One-shot rclone-first import: verify, adopt, then rebuild that folder's manifest branch. Re-call until `complete: true` |
| `copy_prefix` | **Admin.** Server-side folder copy without round-tripping bytes through the client. Pure file op: D1 records are not repointed, so run the adopt/backfill path on the destination |
| `regenerate_manifest_folder` | **Admin.** Rebuild one folder's manifest branch, rescanning the whole subtree, without touching other branches. Human approval required — the rebuild publishes loose files |

Bulk runs are budget-bounded rather than time-bounded: every bulk tool spends from
one per-invocation subrequest ledger (default 40; `BULK_OP_BUDGET` or
`worker.paidPlan: true` raises it to 900). A run that hits the budget answers
`complete: false` with work remaining — re-call it, and do not report success.

### Exam tools (`admin` scope, and `EXAMS_DB` must be bound)

Eleven tools over scheduled exams. Each one dispatches a request through the same
`handleExamAdminRoutes` the admin console uses, so validation, audit entries,
release emails and the dedicated-database contract are identical; every one of
them requires the `admin` scope, and an instance without the `EXAMS_DB` binding
answers with an error naming the binding rather than a partial result.

| Tool | Purpose |
|---|---|
| `list_exams` | Every scheduled exam with aggregate attempt stats (attempts, distinct students, submitted, in progress, pending grading, average score) |
| `get_exam` | One exam in full: schedule config, pack summary (item types and counts), per-question difficulty stats, attempts (`include: "scores"` for the scores panel payload with the answer key, `include: "attempts"` for the attempt list only) |
| `create_exam` | Schedule an exam around an existing exam-type content pack (create the pack first with `create_content_draft` / `create_content_pack`, `contentType: "exam"`) |
| `update_exam` | Edit title and schedule config (window, attempts, duration, pass mark, release policy, answer visibility). Affects new attempts only. Human approval required |
| `exam_action` | Lifecycle actions: `close` stops accepting new attempts while in-flight ones finish |
| `get_exam_attempt` | One attempt in full: every answer, per-question verdict, the answer key (admin view), written answers with grader feedback, timing, flags |
| `list_grading_queue` | Submitted attempts whose written answers still await a grade, with the student's answer beside the model answer and rubric; oldest first, capped at 100 |
| `export_grading_queue` | Export pending written answers for offline or model-assisted grading (`json` by default, or CSV) |
| `import_grades` | Apply graded written answers in bulk — the return path for `export_grading_queue`: `grades[]` or the filled-in CSV text |
| `grade_attempt` | Grade one attempt's written answers (`{ written: { [questionId]: { score (0–100), feedback } } }`); scores recompute immediately and the attempt re-releases per policy. Human approval required |
| `export_exam_csv` | Scores as CSV text: with `examId`, the per-exam sheet (student, started/submitted, score, per-question verdicts, written feedback) |

## What a call costs

Measured against this repo's own harness (`src/__tests__/mcp-surgical.test.ts`
and the registry in `mcp/tools.ts`), not estimated:

| Surface | Size |
|---|---|
| `tools/list` for an authoring token | 83 tools, 61.5 KB (~15.4k tokens) |
| `initialize` instructions (authoring) | 22.9 KB (~5.7k tokens) |
| Every `tools/call` response | the payload twice — once as `content[].text`, once as `structuredContent` (~2.1x the raw JSON on the wire) |

So an authoring session spends ~21k tokens before the first useful call, and
every answer costs double. Both are known and deliberate for now (the doubled
response is what makes every client work); treat them as the floor, not the
budget.

The per-operation costs are what a tool can control, and one of them dominated:
editing a field in a pack used to mean moving the whole body both ways.

| One explanation edit in a 176 KB / 400-question pack | Wire traffic |
|---|---|
| `get_content_object` (whole body) + `update_draft_body` | 597 KB (~149k tokens) |
| `get_content_object` (`jsonPointer`) + `patch_draft_body` | 1.9 KB (~490 tokens) |

That is ~307x on the same edit, and it is what makes a pack at the 2 MB cap
editable at all — the whole-body path does not fit in a context window.
`patch_published_content` has always worked this way for live files; drafts now
have the same pair.

Two more rules that keep a call small, both already enforced:

- **A truncated body is not a partial answer.** `maxChars` cuts mid-token, so a
  truncated JSON body cannot be parsed or re-sent. For JSON use `jsonPointer`.
- **Push filters down.** `list_content_objects` filters status/engine/language/
  title in SQL, `search_published_questions` matches in the index, and
  `question_read` reads only the page window it was asked for — none of them
  return a set for the caller to sift.

### Where the cost is now, so the next argument starts here

Measured in this repo, not estimated:

| Where | Size | Lever tried | What it bought |
|---|---|---|---|
| `tools/list` (96 tools, admin) | 71.7 KB (~17.9k tokens) | trimmed the five longest descriptions | ~158 tokens — the ceiling for a description-only pass |
| — of which tool descriptions | 26.3 KB (~6.6k tokens) | | |
| — of which schema prose | 17.2 KB (~4.3k tokens) | property-description pass, not done | ~500-700 tokens, by the count of pure restatements (2.8 KB) |
| — of which schema structure | ~22.5 KB | nothing can remove it | |
| `initialize` instructions | 25.4 KB (~6.3k tokens) | | |
| every `tools/call` | payload sent twice (2.1x) | the opt-in switch below | 45% off every call |

So the tool list is mostly the shape of the objects rather than words, and the
one large, repeatable win was the response switch. If someone wants to attack
the list itself, the honest target is the schemas — and the only thing that
shrinks those is fewer tools or a narrower toolset, not better prose.

The server also exposes **prompts** — these surface in the client's slash(`/`) menu (Claude, Cursor, Codex, …) as ready-made workflows:

| Prompt | Purpose |
|---|---|
| `qbank_from_pdf` | Parse a PDF/notes into a best-of-five QBank pack |
| `emq_from_topic` | Author extended-matching sets (shared option list + stems) |
| `flashcards_from_notes` | Turn notes into a basic + cloze flashcard deck |
| `osce_station_from_case` | Author a full OSCE station with scored rubric |
| `written_set_from_topic` | Written prompts with model answers + rubrics |
| `article_with_sidecar` | Library article with sidecar metadata |
| `content_quality_review` | Audit an existing pack and apply safe fixes |
| `translate_pack` | Translate a pack (schema/ids/images preserved) |

The `instructions` field on `initialize` describes every engine's JSON shape
(`quiz`, `bank`, `written`, `mixed`, `flashcard`, `osce`, `video`, `library`).

## What the search index covers

`qbank`, `flashcard` and `osce`. A hit says what it opens: a question opens
inside its pack, a card or an OSCE station opens the deck it belongs to — those
have no page of their own, so the result says so rather than implying it is the
item. Only the face a student sees before answering is indexed: a flashcard's
back, an OSCE station's hidden profile and rubric, and a written prompt's model
answer never enter the index, so a station cannot be found by searching its
diagnosis.

Two categories are deliberately out, and this is a decision rather than an
omission — do not "fix" it without asking:

- `library` is **titles only**. Articles are not in the full-text index, by
  decision: indexing an article body means chunking a long document, which
  changes what a hit opens and what a snippet means. A library search result
  stays a title match, which is what the app already does. `SEARCH_EXCLUDED` in
  `search-index.ts` refuses the category at the top of the extractor, so no
  future extractor can index article text by accident, and a test feeds an
  article-shaped document through it to prove it yields nothing.
- `written` has no student route that opens a pack by uid, so a hit would have
  nowhere to go.

A cloze card's stored text carries its answers inline
(`…treated with {{c1::digoxin immune Fab}}`). The markup is stripped to `[…]`
before the text can become a title, body or snippet, using the same pattern as
the app's own `clozeIndices`, so searching the hidden term does not find the
card that tests it. A malformed cloze is left exactly as the app leaves it —
the student sees the raw text too, so indexing it leaks nothing.

A pack with more items than the per-pack cap (2,000) is indexed partially, and
that is now reported rather than silent: `RefreshResult.cappedPacks`, the
`search_state.capped_packs` column (migration 0036) and the `cappedPacks` field
on the search status endpoint, so "part of this deck is not searchable" is a
fact the instance states.

Measured cost: about 331 bytes of index per flashcard, 252 per OSCE station and
260 per question, so a 100-card deck costs ~34 KB of `search_docs`.

## Response shape: the opt-in compact switch

By default a `tools/call` result carries its payload twice — as `content[].text`
and as `structuredContent` — which is what makes every MCP client work and costs
about 2.1x the raw JSON on the wire. A client that wants one or the other can ask:

| How | Value |
|---|---|
| HTTP header | `x-osler-mcp-response: text` or `structured` |
| Per call | `params._meta["osler/response"]` = `text` or `structured` |

- `text` — the payload once, as text content, no `structuredContent`. Any client
  can still parse it.
- `structured` — `structuredContent` once, and a small digest in the text block
  naming the byte size and top-level keys.
- `both` (default) — today's shape. Unset means this, and an unrecognised value
  is ignored rather than refused, so a typo cannot break a connection.

Measured on a 40-question draft body: 25,412 bytes in `both`, 13,957 in `text`,
11,778 in `structured` — 45% off every call.

## Direct file uploads (a body does not have to be inline)

MCP is JSON-RPC over JSON, so a pack body passed as a tool argument travels
through the model: the agent reads the file, holds it in context, and emits it
again inside the call. For a small pack that is fine; for a 2 MB `.json` file
it is slow, expensive and fragile.

**Stage the file instead.** `POST /v1/mcp/upload` takes the file bytes
directly — multipart (`file` field) or a raw body with `?filename=` — and
answers with an `uploadId`:

```bash
curl -X POST https://<worker-host>/v1/mcp/upload \
  -H "Authorization: Bearer osler_mcp_..." \
  -F "file=@cardio-pack.json"
# → { "ok": true, "uploadId": "6f1c…", "filename": "cardio-pack.json",
#     "contentType": "application/json", "size": 184320 }
```

Every body-taking tool then accepts `bodyUploadId` instead of inline text —
`create_content_draft`, `create_content_pack`, `bulk_create_content_packs`,
`update_draft_body`, `bulk_update_draft_bodies`, `import_content_packs` and
`validate_content` — and assets accept `uploadId` (`upload_asset`, and the
`assets[]` array of a pack):

```jsonc
// create_content_pack
{ "contentType": "quiz", "title": "Cardio block", "bodyUploadId": "6f1c…" }
```

Clients with no shell access use the `stage_upload` tool instead (same
result, the bytes ride in the tool call); `list_uploads` and `delete_upload`
manage what is staged.

Rules:

- **Owner-bound.** A staged file lives under the uploader's own folder, so
  one operator can never read or reference another's upload.
- **Never published.** Staged files live in `mcp-uploads/`, outside
  `content-files/`, `content-staging/` and `content-manifests/` — a staged
  draft body is never served to students and never walked by the manifest
  generators.
- **Bounded.** 10 MB per staged file, and at most 1000 staged files / 2 GB
  held per account — staged files have no expiry, so the folder itself is
  capped; delete what you no longer need. The body tools keep their own
  2 MB cap, and staging never widens a limit.
- **Authoring-only.** A student token cannot stage files (403).
- **Same auth, same gates.** The bearer token that talks to `/v1/mcp` is the one that
  talks to `/v1/mcp/upload`, and the route carries the upload tools' gates:
  a token bound to a batch/semester or to permission groups without the
  tool's group (`content` to stage/delete, `read` to list) refuses here
  exactly as over RPC. `DELETE /v1/mcp/upload/<id>` parks for human
  approval like `delete_upload` — the 403 carries the `approvalId`, a
  human approves in Settings → AI Agents, and the re-call spends it as
  `DELETE /v1/mcp/upload/<id>?approvalId=<id>`.

## Content standards (defaults the server instructs every agent to follow)

### Verbatim-first parsing

Transcription from source PDFs is verbatim: stems, options, correct letters,
and explanations are copied exactly as printed — no paraphrasing, no
reordering options, no completing truncated sentences from knowledge, no
"improved" vignettes. `correct` comes from the source answer key (inline or
trailing table), never from inference; a missing or ambiguous key stays
unresolved and flagged until a human resolves it against the source. Content
may only be composed or altered when explicitly instructed (e.g. "author new
questions", "translate", "rewrite").

### 20-question blocks

Every new or rewritten `quiz` / `bank` / `written` / `mixed` pack follows the
Block system unless explicitly told otherwise (it is already applied across
the live library):

- Count items in array order (`questions`, `prompts`, flattened bank
  sub-questions, EMQ stems in set order, or combined mixed order) — block ranges address these same
  1-based positions the player uses for chapter filtering. Each EMQ stem is
  one item (1 point); the set itself is never an item.
- **≤ 20 items → no `chapters` array** (chapter-free).
- **> 20 items → `chapters` with `ceil(n/20)` blocks of up to 20**: Block 1 =
  items 1–20, Block 2 = 21–40, …, last block takes the remainder (even if < 20
  — never rebalance).
- Exact shape: `{ "id": "block-N", "title": "Block N", "start": <first>, "end": <last> }`
  — sequential, contiguous, gapless, covering 1..n. Example (74 questions):
  1–20, 21–40, 41–60, 61–74.
- No topical chapter names on block packs; no chapter-free packs over 20 items.

## Example: PDF → QBank pipeline

1. Give the agent the PDF path/URL (or its extracted text).
2. Ask it to use the `qbank_from_pdf` prompt (or just describe the goal).
3. The agent studies an existing pack via `read_content_file`, transforms the
   material offline (verbatim — see standards above), applies Block
   chapters when the pack holds more than 20 questions, calls
   `validate_content`, then uploads once with
   `create_content_pack(..., submit: true)`.
4. An admin approves the object in **Admin → Review**; only then does it go
   live and appear in manifests.

## Ops tools (panel mirror)

Announcements (`list/create/update/delete_announcement`, draft by
default, publish approval-gated), push (`get_push_status`,
`send_push`), question flags (`list/get/update_question_flag*` plus
instance-door settings), D1 question banks
(`list/get/create/update_question_bank`,
`list/add/update/delete_bank_question` — delegated to the panel
handler so validation/scope cannot drift), social cards
(`list_social_card_templates`, `create/list/delete_social_card`,
stored per batch in R2), `create_cohort` (pathless instance admin
only, never a bound token), and `list_mcp_approvals` (read-only; the
decision itself is panel-only; the list is pair-scoped like the
decide door, so a semester admin never sees sibling-semester or
batch-wide summaries). Every tool is confined to the
caller's batches/semesters; out-of-scope rows answer not found.

## Security notes

- Tokens are `osler_mcp_…` opaque strings; only a SHA-256 hash is stored, and
  usage is stamped (`last_used_at`, reliably — the write is registered with
  `ExecutionContext.waitUntil` so it survives the response being returned)
  and audit-logged (`mcp_*` actions chain into the tamper-evident audit log).
- Revoke instantly from Settings → AI Agents; expiry is enforced per request.
- **OAuth flow**: authorization codes are single-use, 10-minute TTL, SHA-256
  hashed, and bound to client_id + redirect_uri + PKCE (S256 only — `plain`
  is refused). Registered redirect URIs must be `https://`, loopback
  `http://localhost[:port]`, or a custom app scheme, and never carry a
  fragment. The granted scope is approver-chosen (`content_admin` default,
  `admin` only grantable by `admin` approvers, `student` always available —
  a plain account is downgraded to it automatically — all enforced at both
  authorize and token time, including a demotion re-check that invalidates
  a demoted admin's outstanding admin grants), and exchanged tokens land
  in the same revocable token list. Consent cannot be dressed up: the
  page derives the redirect host (and whether it is this site) from the
  redirect URI itself, never from query params a hand-built link can
  spoof; the worker rebuilds the consent URL from validated fields
  only; granting ANY scope (student included) to a foreign host
  requires typing that host, enforced server-side; the full-admin tier
  is never preselected from the client's scope request; and the
  first-time warning is bound to the `client_id`, so registering a
  familiar client name cannot inherit another client's history; and
  the name/first-time display itself is fetched from the worker's
  authenticated consent-info endpoint, never from consent-page query
  params a hand-built link could spoof (`first_time=0`).
- Non-POST requests are rejected before any token lookup, so scans/bots
  hitting this public path don't cost a D1 round-trip.
- Rate limiting is layered: requests first pass through the worker's shared
  `admin` bucket (600/min/IP) — the same gate first-party admin-panel traffic
  uses — and, once authenticated, each token additionally has its own
  240/min budget. The per-token layer exists because the per-IP bucket alone
  means every token that happens to call out from the same egress IP (a
  hosted agent platform, a shared office NAT) draws from one shared pool —
  without it, a single busy agent could both exhaust its own budget and
  crowd out unrelated tokens or the human admin panel on that IP.
- A single JSON-RPC batch request is capped at 25 entries — without a cap,
  one HTTP request (which only counts once against the rate limit) could
  carry an unbounded number of `tools/call` entries, each doing real D1/R2
  work, turning the batch array into a rate-limit bypass.
- The request body is capped at 30 MB, enforced while the body is streamed
  in rather than by trusting the `Content-Length` header, which a request
  using chunked transfer-encoding can omit or misstate.
- Free-tier budget: Workers 100k req/day, D1 5M row-reads/day, R2 1M class-A
  ops/month — a bulk import typically costs a handful of requests.
