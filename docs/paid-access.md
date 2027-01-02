# Paid access: the security design

What this document covers: how Osler decides that a person may open a paid pack or
use a paid AI allowance, what an operator can turn on around that, and what this
design does **not** defend against. The first slice of the feature is on branch
`feat/entitlements`; the rules below are the ones that slice already enforces.

Not this document: the Cloudflare **paid plan** (`worker.paidPlan`) is a
different "paid" — the account tier the instance itself runs on, sizing
Worker limits (see [plan-limits.md](./plan-limits.md)). It also defaults
the admin panel's deferred sections to auto-load on arrival; that flag
reaches signed-in staff only, as `instance.paidPlan` on
`GET /v1/admin/me`, and grants nobody any content access.

## Where the controls live (2026-12-29)

There is no Paid tab. A pack's lock, price label and copy-protection
switches live on the pack itself in Content, inside the batch workspace:
locking writes `worker.billing.cohortPaidPacks[cohortId]` (plus
`packPrices["cohortId|packId"]` and `packProtection[...]`), so a namesake
pack in another batch stays open and unpriced there. The legacy
instance-wide `paidPacks` list still locks everywhere. Unlocking a student
is the paid-access section on their page in Users; the plan catalogue is
the super-only Paid plans section in Settings. MCP mirrors the same three
surfaces (`list_paid_packs`/`set_paid_pack`, `grant_paid_access`/
`list_paid_access`/`revoke_paid_access`), confined to the caller's managed
batches and to a named workspace. `set_paid_pack` parks for human
approval like `update_config`: it rewrites the billing config, so an
agent cannot un-paywall (or lock, reprice, or re-protect) a pack on
its own say-so.

## The honest part: screenshots

On the open web, capture of text and PDF cannot be prevented. The browser APIs
that can black out a screen (`FairPlay`, `Widevine`, `EME` in general) cover
protected **video and audio** only, they need a licensed pipeline per title, and
iOS Safari exposes no equivalent for an arbitrary page. A student with a phone
camera and a paid page has already won, and no amount of JavaScript changes that.

So this design does not claim to stop copying. It does three things instead:

1. **It makes the bytes hard to get without the session.** Every paid request is
   authorised server-side, and paid bytes never sit in a shared cache.
2. **It makes casual copying a deliberate act.** Copy, print, selection and the
   context menu can be suppressed on a paid page, per instance.
3. **It keeps the answer where it can be revoked.** A grant is a row; revoking it
   takes effect on the next request, not on the next deploy.

There is **no watermark** in this design. It was considered and rejected by the
operator: a visible per-student mark on every page is a permanent tax on reading
for a leak that a determined student leaks anyway.

Detection of screen recording exists only in a native shell (`WKWebView`'s
`isCaptured`, Android's `FLAG_SECURE`). The web app has no such signal, so
nothing in this slice pretends to detect capture.

## Threat model

| Attacker | What they want | What stops them here |
| --- | --- | --- |
| A student who did not pay | The pack's bytes | Every door onto a pack asks the same verdict — the content route, the manifests, the search index, the MCP tools and the qbank choice stats — and the content binding itself is guarded, so a route that forgets the check reads nothing rather than everything |
| A paying student | To hand the pack to their class | Paid bytes are never cached and never carry a long-lived URL; the account is the unit of access, and revocation is immediate |
| A student in cohort A | Cohort B's paid pack | The cohort claim is checked on the credential, and the entitlement is resolved against the requester's own cohort |
| A student with the browser console | To grant themselves a plan | Terms come from the instance config, never from the request; grants are admin-only rows |
| A hostile admin session | To grant quietly | Every grant, extension and revoke is written to the hash-chained `admin_audit` log with the actor, the item and the expiry |

## Server-side authority

Every decision is made in the Worker, from data the Worker already owns:

- **A request names, it never prices.** The only inputs are a plan id or a pack
  id. The AI allowance, the storage size and the price label come from
  `worker.billing.plans`, which only an admin can write (`PUT
  /v1/admin/billing/plans`). A client that sends `tokensPerDay` is ignored,
  because no code path reads it from a request.
- **The plan is resolved on the server, per call.** `/v1/ai/chat` resolves the
  caller's access before it checks the budget, and `/v1/content/*` resolves it
  before it reads a byte. The browser is told the outcome, never asked for it.
- **The refusal is a code, not a hint.** `pack_requires_purchase`,
  `pack_needs_account`, `ai_allowance_reached`, `ai_cap_reached`. The client
  turns each into one sentence; none of them is trusted to gate anything.

## Where resolution sits

The Worker already resolves a cohort on the first line of every request, from a
config read cached for a minute per isolate (`worker-plan.ts`). Paid access rides
the same read: `worker.billing` is parsed into that cached snapshot, so the
content gate knows which packs are sold without a second R2 read on the hot path.

The grants themselves are one indexed D1 read per request
(`readEntitlementsForUser`: the caller's own rows plus their cohort's). It is
skipped entirely when the instance sells nothing, so an install that never
configures billing pays neither the query nor a new branch.

Resolution is a pure function (`resolveAccess`) over rows, config and a clock, so
the rules have one shape and a test can drive them without a database.

## The order of the gate

```
credential (session | guest | media token)  →  cohort match  →  entitlement  →  cache
```

The order is the security property. `contentAccessGranted` runs before any cache
lookup, and the paid check runs immediately after it, still before the cache. A
cached paid pack is the one mistake that gives the product away, so:

- a paid request **never reads** the shared edge cache, and
- a paid request **never populates** it (`useEdgeCache = false`).

This is not a setting. It is a correctness rule, and it is the reason the gate
sits where it does rather than in the client.

## Every door, not one

A pack is not only served by `/v1/content/*`. The same bytes are reachable
through five other surfaces, and the rule that decides who may open a pack lives
in one module (`pack-access.ts`) so they cannot drift apart:

| Door | What it does |
| --- | --- |
| `GET /v1/content/*` | The verdict runs after the credential and cohort check and before the cache; refusal is `pack_requires_purchase` or `pack_needs_account` |
| `GET /v1/content-manifests/*` | The tree is filtered per reader: a paid pack's node is **omitted**, not redacted, and the route stops using the shared edge cache while anything is for sale. The **raw** manifest is memoised per isolate (30s, coalesced, keyed by cohort/semester scope and the caller's `?v=` stamp, cleared by a publish in that isolate) and the filter runs per request on top of it, so a selling instance no longer pays one R2 read per student per hub load. The answer is always `private, no-store` while anything is for sale — even for a reader blocked from nothing, whose unfiltered tree names every paid pack — with an ETag salted by the reader's blocked set, so a revoked grant can never revalidate against the copy it held. |
| `GET /v1/search`, `GET /v1/content/edit-events` | A hit or an event inside a pack the caller cannot open is left out of the answer entirely — a title, a path and a stem are the pack's contents in miniature |
| `POST /v1/mcp` (`question_read`, `content_search`, `search_published_questions`) | The study suite asks the same verdict; `question_read` refuses a pack the token holds no grant for instead of redacting it |
| `GET /v1/qbank/stats?uid=…`, `POST /v1/qbank/stats` | Peer choice percentages are the pack in miniature, and neither request names a path — only a uid (the query on the read, the body on the report). Both ask the one uid verdict: the uid is resolved through the manifests (uid → path → pack id) and judged against the caller's blocked set. A blocked pack and a uid no manifest publishes answer the same 404 — on the report before anything is written, so a writer who may not open the pack cannot move its percentages either. This door shows no purchase prompt, so a distinct refusal would only confirm that the paid pack exists (a withdrawn pack's counters must not keep answering, and a report must not mint new ones); a manifest that cannot be read 503s rather than guessing. The same indistinguishable-404 rule covers a paid D1 bank (`/v1/question-banks/:id/*`): the student list omits it, and probing its id answers exactly like a missing bank. The content route keeps its 403 codes, because there the refusal is the purchase/sign-in prompt itself. A caller blocked from nothing pays no manifest read |

Underneath the first four, `paidGuardBucket` wraps the content binding for the
duration of a request: a key under a paid pack this reader holds no grant for
reads as missing, to every route in the handler, including one written later.
It costs nothing on an instance that sells nothing, and nothing until the first
paid key is touched. The cron is deliberately outside it — it builds the search
index from every pack and has no reader at all — and so is `/v1/mcp`, which
wraps its own bucket once the token identifies the caller. The stats doors read
and write counters in D1, not the bucket, so the guard cannot cover them: their explicit
uid verdict is the only line, which is why it fails closed on an unreadable
manifest and on a uid no manifest publishes.

`question_read`'s `reveal` flag is bounded separately, because an answer key is
not a billing question: a staff-scope token always gets answers, and a student
gets them only for a pack they have a finished session for in their own sync
store. A `student`-scope token held by a staff account is a student here (and
for the paid verdict above): the token's scope, not the account's role, is the
authority. Anything else is an answer-key API, sold or not.

## Failure modes this design answers

| Failure | Answer |
| --- | --- |
| A cached copy served to a non-payer | Paid paths bypass the shared cache in both directions; the response is `private, no-store`, and the service worker refuses to store any `no-store`/`x-osler-paid` answer (the Cache API does not enforce that for a worker) and drops copies an older worker stored |
| A revoked grant still working | Resolution ignores revoked rows on every request; nothing is cached long enough to outlive it |
| A grant replayed (retried admin action, replayed webhook) | A partial unique index on live rows, and a grant that finds a live row extends it instead of inserting a second |
| A student reaching another cohort's paid pack | The credential's cohort must match the request's, as it already must for any content; grants are read for the requester's own cohort only |
| An expired subscription still working | `expires_at` is compared to the request clock on every resolution |
| A plan deleted while grants exist | A grant names a plan id; a plan that is no longer configured grants nothing, so terms can never outlive the config |
| A guest credential reaching a paid pack | Guests hold no grants; they get `pack_needs_account` and a sign-in prompt |
| Staff locked out of their own paid content | `admin` and `content_admin` read across packs, as they already read across cohorts |
| A malformed billing config | An invalid plan bundle id drops (granting a guessed pack would give content away); an invalid paid-pack entry keeps its pack locked under the id it plausibly named and warns, so a typo never opens the pack it meant to sell. New invalid ids are refused at every write door: a pack id is exactly `category/pack`, a known lowercase category, no whitespace or case variant |
| The config cannot be read on a cold isolate | Billing is *unknown*, not empty: nothing is cached as "nothing is sold", and the content/search/manifest/bank/Anki/export/MCP doors answer a retryable 503 (`billing_config_unavailable`) until a read answers. A missing config document is a fresh instance that genuinely sells nothing and serves normally; a later read failure keeps the last known billing |
| A free card referencing paid media in an .apkg export | The builder applies the same media-owner rule as the Anki door: cross-pack media needs a published owner pack the student may open, paid media never rides on a free card, and every bundled media owner pack is recorded in `source_packs` for the download re-check |
| A paid pack announced by push | Cohort push announces a paid pack generically — no pack title in the body, no uid in the navigate — because the cohort audience includes students without a grant. Unknown billing genericizes too |

## The manual grant is a money path

The operator's model is that a gateway is not available to every instance, so an
admin takes payment outside the app (bank transfer, InstaPay, cash) and flips the
entitlement by hand. That makes `POST /v1/admin/entitlements` a payment endpoint
in everything but name, and it is treated as one:

- **Admin only, scoped like the people routes.** The instance admin acts
  everywhere; a `batch_admin` grants and revokes only inside a batch they
  manage, for a student in that batch (see the Users section below).
  Rewriting what the instance sells (`PUT /v1/admin/billing/plans`) stays
  an instance act.
- **Audited.** `grant_entitlement`, `extend_entitlement` and `revoke_entitlement`
  are written to `admin_audit`, the hash-chained log, with the actor, the
  subject, the plan or pack, the expiry and the note. A grant with no record is
  the failure this prevents.
- **Bounded.** An expiry is optional but capped at 730 days; a plan id must exist
  in the config; a pack id must be a real path.
- **Reversible.** Revoking is a column write, so the row stays in the audit trail
  while access stops immediately.

What it does **not** yet have, and should before a gateway is wired: an
`orders` table keyed by the provider reference with a unique constraint, so a
replayed webhook cannot grant twice; a refund path that revokes; and a
reconciliation screen.

## What an operator can turn on

`worker.billing.protection` carries four switches: `blockCopy`, `blockPrint`,
`blockSelect`, `blockContextMenu`. They are on by default for a paid pack, an
explicit `false` is the only way to turn one off, and the enabled set travels on
the content response itself as `x-osler-protect` — so the setting cannot be
changed by the browser, and a paid page and its policy always agree.

## The AI promise, in the buyer's unit

A plan's AI field is **answers a day**, because that is the sentence an admin
can say to a student. The Worker turns it into a token budget with one named
constant (`TOKENS_PER_ANSWER`, 1,800, sized from the tutor's 1,024-token output
cap plus the conversation that rides with it), and the dollars-per-day ledger
underneath is unchanged and still binds: an estimate that drifts cannot spend
money nobody approved.

An operator who wants a raw token budget can still set one, and it wins over the
estimate, because that is the more specific instruction. What no client can set
is either.

## What is not defended

- **Screenshots and screen recording.** Impossible on the web, by construction.
- **A determined student who copies text by hand, or photographs the page.**
- **A compromised Worker secret.** Whoever holds `JWT_SECRET` can mint a session;
  the same is true of every other gate in this Worker.
- **Payment fraud.** No gateway is wired in this slice, so there is nothing to
  defraud yet; when one is, the webhook HMAC and idempotency rules above become
  the control.
- **Storage add-ons beyond the pool.** A plan can raise a user's sync budget, but
  the D1 pool underneath is a fixed size (six shards, about 2.5 GB usable on the
  free tier). Selling more storage than the pool holds is selling something the
  instance cannot deliver; the operator has to size the pool first.

## The first slice, in this branch

- `migrations/0037_entitlements.sql`: the grant table, with the partial unique
  index that makes a replay a no-op.
- `src/entitlements.ts`: config parsing (plans with an answers-a-day promise,
  paid packs, protection switches), pure resolution, grant/revoke/list.
- `worker-plan.ts`: `worker.billing` parsed into the cached config read.
- `index.ts`: the paid-pack gate and cache bypass on `/v1/content/*`, per-user
  storage limits on sync, and four admin routes (plans, access view, grant,
  revoke).
- `ai.ts`: the plan's allowance replaces the default for an instance-funded call,
  the per-student cap stops applying to a subscriber, and `/v1/ai/usage` reports
  the plan.
- Tests: `src/__tests__/entitlements.test.ts`.

Not in this slice: the admin screen, the client-side protection hook, invites
carrying a grant, and any payment provider.

## Round-2 hardening notes (2026-12-24)

What changed in code, and what is deliberately left as an operator decision:

- **Two live plans keep both pack sets.** `resolveAccess` used to add only
  the chosen plan's `packIds`, so a cohort AI plan silently un-bought a
  personal content plan's packs. Every live plan's bundled packs now count;
  the AI allowance still comes from the single largest plan, because two
  token budgets do not add up to a promise anybody sold.
- **The AI allowance prices the request, not only the past.** `/v1/ai/chat`
  (and the admin assistant's model call) now refuse when used + estimated
  input + the feature's output cap would cross the daily token allowance.
  Before, one call could carry ~1 MB of messages against a 60k allowance
  and pass. The estimate (`estimateMessageTokens`, chars/2) is a pre-flight
  ceiling only; the ledger still records the provider's real usage.
  Parallel calls can still each pass against the same remaining allowance —
  the per-minute `ai:chat` bucket bounds that burst, and a reservation
  ledger is the fix if that ever needs to be exact.
- **D1 question banks were not paid-gated** (closed later, below).
- **Voice minutes are part of a plan.** A plan may carry
  `voiceMinutesPerDay`; the student's daily voice minute ceiling rises to
  it, and the per-student voice dollar ceiling rises with it, priced at the
  instance's own `ai.voice.priceMicrosPerMin`, because at the default rate
  the dollar ceiling binds before the minute ceiling and minutes alone would
  be a promise the dollar cap refuses first. The most minutes any live plan
  carries count, like the bundled packs. A plan can only raise either
  ceiling, never lower it, an uncapped (`null`) instance ceiling stays
  uncapped, and the instance-wide daily voice ceiling (`ai.voice.usdPerDay`)
  is the operator's bill and is not raised by a plan. A plan with no
  `voiceMinutesPerDay` leaves the instance voice defaults exactly as they
  were.

## The `.apkg` export builder

Built. `POST /v1/exports` queues a row (identical pending export returns the
existing row; at most five pending per account, `export_queue_full`), the
build runs after the response and again from the hourly cron claiming
`queued` rows, `GET /v1/exports/:id` reports status in every state
(`queued`/`building`/`ready`/`failed`/`expired`, with the failure code), and
`GET /v1/exports/:id/download` serves the file to its owner only.

Owner-approved limits: **at most 5,000 cards, at most 50MB of bundled media,
download expires seven days after the build** (the hourly cron deletes the
expired object and marks the row `expired`). An export past a limit fails by
name (`export_too_many_cards`, `export_media_too_large`) instead of silently
truncating; the student narrows the scope and retries. `includeMedia: false`
bundles no media.

How the four design requirements landed:

1. **Card source.** The student's own cards from content they are entitled
   to: the builder joins the synced `flashcards` document (due state; a
   reset tombstone counts as new, and a never-studied card counts as due) to the published flashcard packs in the export's cohort
   and semester. Scopes: `all`, `pack` (leaf uid, path, or paid-pack id),
   `deck` (branch uid or path prefix), `due` (a deck selector, or `*` for
   everything due). The server `cards` table still has no writer and is not
   the source.
2. **Entitlement at build and download.** Packs the owner may not open are
   dropped at build time; the packs the file drew from are recorded
   (`source_packs`, migration 0049) and re-checked at download, so a revoked
   grant answers `export_entitlement_revoked` instead of serving paid cards
   until expiry.
3. **Format writer.** No new dependency: `cloudflare/worker/src/apkg/`
   hand-rolls the legacy Anki package (schema-11 `collection.anki2` SQLite
   file, `media` map, numeric media blobs) with a bulk-load SQLite writer and
   a stored-entry ZIP writer. Note GUIDs are deterministic hashes of pack
   path + card id, so re-exporting updates notes in Anki instead of
   duplicating them. Cards arrive as new (no scheduling history), matching
   the client's TSV export. A broken media reference drops that image, not
   the export; external/data-URI media is not bundled.
4. **Download route.** Owner-only, `private, no-store`, re-checks ownership,
   expiry and entitlement; another student's id answers `export_unknown`,
   indistinguishable from a nonexistent one.

## Round-3 hardening notes (2026-12-24)

What changed in code, and what is deliberately left as an operator decision:

- **Stored bytes get the same serve decision on every door.** Exam pack
  assets (`GET /v1/exams/:id/assets/*`) and the admin raw preview
  (`GET /v1/admin/content/r2-content?raw=1`) served the uploader's stored
  content type verbatim, so an SVG/HTML object rendered — script included —
  in the worker origin. Both now run `contentServeDecision` (HTML/script
  download, SVG under its no-script policy, images unchanged), the exam
  route sets `nosniff`, and on the content/admin-asset routes the serve
  policy now lands after `SECURITY_HEADERS` instead of being overwritten
  by it.
- **Every request body is size-bounded.** The exam submit, grading-import
  CSV, admin draft save, Gemini live-token mint, MCP OAuth register/token
  and the remaining admin option reads buffered unbounded bodies
  (`request.text()`/`request.json()`); they now read through the capped
  helpers in `http.ts` at the caps their sibling routes already used
  (1 MB, or the existing 30 MB large-body ceiling). OAuth registration
  additionally caps `redirect_uris` at 10 entries of 2048 chars, since it
  is pre-auth and stores the list verbatim.
- **Metering gaps closed at existing numbers.** `PUT /v1/me/cohort` and
  `/v1/me/semester` spend `account:mutation`; `GET /v1/auth/me`, account
  sessions/MCP-tokens/Gemini-key reads spend `student_read_user`; logout
  spends `auth:refresh`; the public `/og` card spends `public:metadata`;
  PDF text extraction gained the per-user half of its existing ceiling
  (`pdf:text_user`, same 30/min, plan-fixed like `pdf:text`).
- **Exam list cost no longer grows with history.** `GET /v1/exams` loaded
  every attempt the student had ever made, answer blobs included, to
  decorate the list; it now reads only the listed exams' attempts and
  only the columns the decoration uses.
- **Internal errors stay internal.** Search and PDF failures no longer
  return the raw index/parser message to the student.

Left as operator/product decisions, with no numbers changed here:

- **Exam autosave writes are outside the daily ingest cap.** Progress
  autosaves are one D1 row update per save at up to `exam_user`
  (240/min); a student looping autosaves can spend write budget the
  ingest cap does not count. Counting or coalescing autosaves risks
  losing answers if the client does not retry, so the trade-off (cap,
  minimum interval, or accept) is a product call.
- **OAuth client registrations have no retention sweep.** Registration is
  now size-bounded and rate-limited, but rows accumulate forever; a
  retention window for clients that never completed a flow is an
  operator decision.
- **AI chat still accepts client-sent `system` messages** (the tutor's
  own prompt travels that way today), so a student can add instructions
  of their own on top of a feature prompt. Moving the tutor prompt
  server-side is a product change, not done here.

## Round-5 hardening notes (2026-12-24)

Local code audit only — nothing here was deployed or run against a live
instance. What changed in code, at numbers the codebase already used, and
what is deliberately left as an operator decision:

- **One assistant turn has a read budget.** `maxSteps` (4) bounded model
  turns, not the tool calls inside one turn: a single reply could fan out
  to as many reads as the provider would emit, and the read list includes
  expensive tools (`download_folder` 200 files / 15 MB a call,
  `export_content_packs` 8 MB, `parse_pdf` a 20 MB decode) whose results
  are truncated to 6,000 chars for the model anyway — unbounded instance
  cost a prompt-injected model could spend with no confirmation. A turn
  now executes at most 20 model-requested reads across all steps
  (`MAX_TOOL_CALLS_PER_TURN`, the same 20 the conversation store keeps per
  message); calls past the budget are refused as tool results and never
  run. Expensive reads stay reads — reclassifying them as
  confirmation-gated writes would dump multi-megabyte results into the
  panel on confirm, which is a product/UX change, not done here.
- **Announcement bodies are bounded in the parser.** The title was capped
  at 200 chars and `bodyMd` was not capped at all, so the route's 1 MB
  JSON ceiling was the only bound, the row stored it verbatim, and the
  student read returns up to 50 announcements — one staff post could make
  every cohort read tens of megabytes. `parseAnnouncementInput` now
  refuses a body past 8,000 chars (`MAX_ANNOUNCEMENT_BODY_CHARS`, the
  ceiling already applied to stored assistant messages) with the existing
  `invalid_body_md` code. Longer markdown notices would be a product
  decision to raise it.

Left as an operator/product decision, with no numbers changed here:

- **MCP staged uploads have no total quota and no expiry.** Each staged
  file is capped at 10 MB (`MAX_UPLOAD_BYTES`), staging is owner-bound
  under `mcp-uploads/<userId>/` outside every published keyspace, and the
  route spends the `admin` (600/min per IP) and `mcp_token` (240/min per
  token) buckets — but nothing bounds how many files or bytes one owner
  accumulates, and nothing ever prunes them: there is no cron sweep of
  `mcp-uploads/`, so staged bytes live until the owner calls
  `delete_upload`. At the bucket ceiling that is a theoretical
  240 × 10 MB a minute of new staging per token. The fix needs product
  numbers first — a per-owner file/byte quota, a retention window, and
  what happens to a staged file a draft still references — so this round
  documents it and changes nothing.

## Round-6 hardening notes (2026-12-24)

Local code audit only — nothing here was deployed or run against a live
instance. Scope was the surfaces earlier rounds had not swept: exam
integrity and the answer key, realtime/Durable Objects, media/R2 serving,
and their limits and cost. Every defect below was proven by a failing test
first; no product numbers were changed.

- **The attempt cap is decided in the write, not before it.** Exam start
  checked the policy (single / max attempts), the exam's status and its
  window, then inserted. A start that stalled between the check and the
  insert while another attempt started and submitted landed a second
  attempt against a spent single-attempt policy — the one-in-progress
  index cannot stop that, because by insert time nothing is in progress.
  The INSERT is now guarded (`INSERT … SELECT … WHERE status/window/cap`,
  `attempt_number` counted in the same statement, `RETURNING` it), and a
  refused guard answers with whichever refusal is now true: resume the
  running attempt, else the precise 403. The same guard closes a
  close/convert/window-end landing in the gap.
- **Exam CSV exports cannot carry spreadsheet formulas.** Written answers
  and display names are student-controlled text landing in an admin's
  spreadsheet, and `csvEscape` quoted them without neutralising a leading
  `=`, `+`, `-` or `@` — a formula to Excel/Sheets, not text. String cells
  with a formula-leading first non-space character now carry an apostrophe
  prefix; real numbers stay numeric, and the grading round-trip columns
  (ids, score, feedback) are unaffected in shape.
- **Voice text frames share the prompt ceiling, and setup happens once.**
  The relay capped the setup system prompt at 20,000 chars but forwarded a
  typed turn (`text.in`) and each history turn at up to the 2 MB frame
  ceiling — unbounded model input inside a session billed by the minute.
  All three now share the one 20,000-char ceiling. Separately, a second
  `setup` frame was forwarded upstream and written to DO storage every
  time: a setup flood was unbounded provider/DO cost and a mid-session
  prompt swap. One setup per session is now forwarded; later ones are
  dropped with the session left up (persisted flag plus a synchronous
  in-memory twin for interleaved frames).
- **Exam media answers Range requests.** `GET /v1/exams/:id/assets/*` had
  no Range support, so every seek in a video/audio exhibit re-downloaded
  the whole object, while the content route has served slices all along.
  A Range request now costs one `head()` plus one ranged `get()`, answers
  206/`Content-Range` (416 when unsatisfiable, full 200 for
  malformed/multi-range, matching `/v1/content`), and never reads or
  writes the full-body edge entry. The same door also answered malformed
  percent-encoding with an uncaught `URIError` (a 500 for a junk path; now
  the content route's 404), and its ticket verifier HMACed an
  attacker-sized string with no length cap (now the realtime ticket's
  1024-char ceiling, checked before hashing).

Left as operator/product decisions, with no numbers changed here:

- **Realtime tickets are replayable inside their 60 seconds.** The ticket
  is not single-use: within its TTL it can open sockets up to the per-user
  cap (24) and the `realtime_user` bucket (24/min), each re-checked
  against the live session row. Making it single-use needs a consumed-ticket
  store (a DO or D1 write per connect, against the free-tier budget the
  hub's hibernation design protects), so the window is documented, not
  closed.
- **Exam answer maps keep unknown question ids until submit.** Autosave
  stores the normalised map as sent (body-capped at 1 MB, per-answer caps
  already applied); grading ignores unknown ids and the stored verdict
  never carries them. Filtering at autosave would put a pack read on the
  one-UPDATE hot path the hall-burst design protects, and an entry-count
  cap would be a new product number (pack size is unbounded today), so
  neither was invented here. This sits next to the round-3 note on
  autosave writes and the daily ingest cap.

## D1 question banks are paid-gated (2026-12-24)

Eyad decided banks are paid content. A bank carries `paid_pack_id`
(migration `0050`), naming the pack whose entitlement unlocks it — the same
id listed in `paidPacks`, granted directly, or bundled in a plan's
`packIds`, so one purchase opens the pack and the bank built from it. Null
(every pre-existing bank) stays open to its whole cohort.

The student routes enforce it server-side: the list omits a paid bank the
caller cannot open (name and count included), and questions/answers answer
the same 404 as a missing bank — guest and unentitled student alike, so
probing an id cannot confirm the paid bank exists. Staff
read across, as with packs. The flag itself is the authority: removing the
pack from `paidPacks` does not reopen a flagged bank, and a direct pack
grant still unlocks it. Admins set or clear the flag on create or from the
Question banks panel; both are audited. Importing a paid pack into a bank
and flagging it with that pack id is now the supported shape — the bank is
no longer a free door onto paid questions.


## Grants are scoped to the cohort/semester they were sold for (2026-12-25)

A pack id is only unique inside a cohort: batch 61's `qbank/cardio` and a
group cohort's `qbank/cardio` are different content under one id, and a
grant was instance-wide, so buying one opened the other. Migration 0060
adds nullable `cohort_id`/`semester_id` to `entitlements`. A grant may
name the cohort and/or semester it was sold for and then resolves only
in that scope; `NULL` is the legacy shape and keeps resolving everywhere,
so no existing purchase breaks. The billing panel's grant form takes the
optional scope; the Worker validates it against the cohort/semester
registry (a semester names its cohort) and audits it. The live-row
unique index includes the scope: the same pack sold for two batches is
two purchases. One purchase has one identity on every door, though: a
cohort subject's `cohort_id` is stamped with the subject itself (the
MCP/instance door used to leave it `NULL` while the batch panel stamped
it, stacking two live rows for one grant — revoking one left the twin
open), and a semester grant always carries its semester's cohort (the
MCP door now derives it from the registry like the panel). Rows written
under the old spellings are the same grant to the extend and revoke
paths, so an already-split pair moves and dies together.

Every verdict is judged against the **resolved request scope**
(`env.COHORT`/`env.SEMESTER` after the seam), never the reader's active
cohort or home semester: content, manifests, search, edit events, D1
banks, MCP student tools, AI/voice plan perks, sync storage, and
`/v1/me/plan` all pass the scope through. A member deep-linking into a
group cohort they are not currently active in is served (the seam
already authorized the membership); the primary batch's cohort grant no
longer leaks into the group, and the group's own grant opens there.
`/v1/me/plan` also answers on a paid-packs-only instance (no plans
configured): owning a pack outright is still owning it.

The same round closed the cohort/semester seams around paid content:
edit events carry `semester_id` (a semester publish no longer names its
pack to the batch's other semesters), QBank choice stats are stored
under a scope-prefixed uid (peer percentages are the reader's own
cohort/semester), a batch-wide manifest write regenerates the semester
manifests that merge it, the content-version memo is keyed by
cohort+semester, the realtime poke follows membership, exams list/start
follow the resolved cohort, public `/v1/config|curriculum|content-version`
bind the scope their URL names, and the client sends the scope prefix on
AI/analytics/gemini/voice/realtime-ticket/config fetches. Migration 0060
also creates the core `question_item_stats` table `attempts.ts` always
assumed. Known remaining gap, deliberately not in this round: client
sync progress documents are keyed by pack uid globally, so the same uid
in two cohorts shares local progress (server attempt/score tables are
scoped).

## Activating paid items from Users (2026-12-28)

A student's page in admin Users carries a Paid access section under the
cohort checklist: every plan (with its answers, voice minutes and
bundled packs) and every pack sold on its own is a switch, flipped
immediately for that student — no typing a student id into the billing
form. The scope selector above the switches says where a flip opens:
one of the student's cohorts, one semester inside it, or everywhere.
Each switch reflects the grant at exactly the chosen scope; when the
item is already open there through another grant (global, cohort-wide,
a plan bundle) the row says so, and the grant list under the switches
labels every live grant with its scope and subject.

The Worker confines a `batch_admin` to that shape: they read the plan
catalog and their own students' access, grant only scoped to a batch
they manage for a student in it, and revoke only grants sold for their
batch. A global grant, another batch's grant and another batch's
student are refused, and the access view (`allScopes=1`, the toggles'
read) never shows a grant scoped to an unmanaged batch — a global user
grant is shown read-only, because it opens content for their student
too. Every flip is the same audited grant/revoke as the billing form;
the revoke record names the row it killed.
