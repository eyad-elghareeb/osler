# MCP

Commits: `8300c60c`, `d89e1089`, `e1713e36`, `4f66a104`, `42f1b460`, `f66c0c51`,
`8100e2ad`, `d6db43e4`, `ae920680`, `f2881f7f`, `d5e887c1`, migration `0024`

MCP is how an agent authors content on an instance. This range added surgical
edits, three new tool families, an opt-in response shape, and closed four holes.

## Surgical draft edits and pointer reads

`d6db43e4`. The old loop was: read the whole draft, change one line, send the whole
draft back. On a 176 KB, 400-question pack that is about 597 KB of wire traffic and
about 149k tokens for a one-line fix, and at the 2 MB cap it does not fit in any
context window at all.

- `get_content_object` and `bulk_get_content_objects` take a `jsonPointer`: one
  slice of a JSON body, valid JSON (unlike `maxChars` truncation), with `updatedAt`
  so a follow-up patch needs no second read. The same 597 KB to 1.9 KB path is
  measured in `mcp-surgical.test.ts`.
- `patch_draft_body`: pointer set/remove or unique find/replace on a **draft**,
  preserving the body's own indentation, behind a required `expectedUpdatedAt`
  guard, with `dryRun`. It writes through `applyDraftBody`, so ownership, the 2 MB
  cap, title derivation, the pending-copy rule and the audit entry are the same as
  `update_draft_body`. A patch cannot take a shortcut the whole-body tool refuses.
- The op engine is shared with `patch_published_content`, so the two cannot drift on
  op semantics.
- `search_published_questions`: the instance's own full-text index over published
  question text, with typo tolerance and pagination, available to every scope.
  Before this, an agent could only match manifest titles and had to download
  manifests to guess. A failed index read is an error, never an empty page.

## Admin tools

`ae920680`. `list_users`, `get_user`, `update_user`, `revoke_user_sessions`,
`list_invites`, `create_invite`, `revoke_invite`, `list_access_requests`,
`decide_access_request`, `list_publish_batches`, `undo_publish_batch`.

Least privilege is expressed in the role model rather than approximated around it:
the roles are student, admin and content_admin, and these tools move people between
student and content_admin only. No tool can create an admin, promote anyone to
admin, or change an existing admin's role. That stays in the panel, so a stolen
admin token cannot mint successors or lock the real admins out. An invite never
carries a role, so minting one cannot create an admin by the side door either.

Every mutating call re-reads the caller's own role and refuses if it is no longer
admin, which catches a demotion landing between token verify and execution. Every
mutating call is audited.

`undo_publish_batch` is deliberately conservative: the first call returns the plan
and a `continueToken` instead of acting, anything that changed since the batch is
reported and left alone, a partial run leaves the batch open, and the manifests and
search index are rebuilt for exactly the categories it touched. Refused in
managed-only mode.

## Response shape

`f2881f7f`. `structuredContent` costs about 2.1x the raw JSON, which is what makes
every client work but costs real tokens. A client can now ask for one shape or the
other with the `x-osler-mcp-response` header or `params._meta['osler/response']`:
`text` drops `structuredContent` (still parseable), `structured` keeps it and leaves
a digest in the text block. Unset means today's shape exactly, and an unrecognised
value is ignored rather than refused, so a typo cannot break a connection.

Measured on a 40-question draft: 25,412 bytes both, 13,957 text, 11,778 structured,
45% off every call.

Five of the longest tool descriptions were cut down. That was worth about 160
tokens, and the commit says plainly that it is the ceiling for a description-only
pass: descriptions are 26.9 KB of a 72 KB `tools/list`, the schemas are 39.7 KB.

## The holes it closed

- **Permanent tokens** (`8300c60c`, `d89e1089`): OAuth grants minted tokens with no
  expiry. They now expire in 60 days, the token response carries `expires_in`, and
  migration 0024 backfills the old rows with 180 days.
- **The consent page's first-time warning was always on** (`f66c0c51`): it checked
  rows that are deleted as soon as a code is exchanged. It now asks `api_tokens`,
  the durable record that the client was authorised here.
- **A foreign host could be granted admin scope** (`8300c60c`): it now requires
  typing the host, enforced in the POST handler.
- **Content metadata ignored ownership** (`e1713e36`): `status`, `target_path` and
  `published_r2_key` were returned to any content_admin token. The HTTP list already
  applied `created_by`; these two never did.
- **Write helpers reached another author's published pack** (`4f66a104`):
  `published_is_readable` is right for remix reads and was wrong for
  `bulk_set_titles` and `setPackTargetPath`.
- **Validation was not owner-gated** (`42f1b460`): a content admin could make the
  Worker parse another author's draft and report what was wrong with it.
- **Exam tools fabricated an admin role** (`8100e2ad`): every route behind it was
  gated on `ctx.isAdmin`, so a content_admin token was refused anyway, but a session
  claiming a role it does not hold is one route edit away from being the hole.

## Editing a submission while it is under review

`a6e0772f`, `0fd53a22`, `8b636055`

A submitted pack's pending copy is a snapshot taken by `submit_for_review`. If an
author edits the draft while the review is open and only the draft moves, the
reviewer approves a candidate that is not what the author believes they submitted,
which is the one outcome this must never produce.

So the edit writes both. `writeDraftAndCandidate` puts the draft and, when the pack
is pending, the candidate, and a failure to write the candidate is reported as the
divergence it is rather than passing as a normal save. The result carries
`duringReview` so a caller can see the edit landed on a submission under review, and
the audit entry records it. An admin editing someone else's pending pack goes
through the same path; another author is still refused by the ownership rule, which
is unchanged.

The write order matters and was wrong in the first version: the draft went first, so
a candidate failure left the author's copy moved and the reviewer on an older
candidate. The candidate is now written first, and a draft failure restores it, so
either failure leaves nothing moved. The delete path, for a pack that had no
candidate at all, is tested too.

Eight tests in `mcp-pending-edit.test.ts`, including the mid-review case (submit,
edit, assert the candidate equals the draft), the stale-token refusal that moves
neither file, the missing-candidate case that creates it rather than diverging, and
the candidate-write failure that says plainly what happened.

## The round-2 review, and what it changed

`0fd53a22`, `8b636055`

Four defects the landing review found in the surgical-edit and search slices, fixed
before they reached `dev`:

- **A cloze card's answers were indexable.** See
  [`06-search.md`](./06-search.md#what-is-indexed-and-what-must-never-be).
- **The per-pack cap was silent.** The flag is now set where the document is
  refused, and reported through `cappedPacks` and migration 0036.
- **The pending edit's write order**, above.
- **The response switch ignored errors.** In `text` mode an error result now drops
  `structuredContent` too, while the message always travels as text and is never
  replaced by a digest of itself. `patch_draft_body`'s blurb says again that
  `expectedUpdatedAt` is REQUIRED, and the default shape is pinned by a
  byte-for-byte comparison with the pre-switch expression rather than by structural
  equivalence.

`test:search-cohorts` now applies every `.sql` in the migrations folder in order
instead of naming them, so the next migration cannot break the harness the way 0036
did.
