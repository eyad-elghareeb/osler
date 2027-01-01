---
name: osler-content-authoring
description: Comprehensive authoring and management manual for Osler medical content packs (Quiz, QBank, Flashcards, OSCE stations, Written prompts, Mixed MCQ+Written packs with chapters, Videos, Library articles, Exam packs) — schemas, the exact markdown subset every field renders, image pipelines and pack assets, MCP tool suite (incl. bulk + round-trip), safety safeguards, agent workflows, and manifest synchronization.
---

# Osler Content Authoring & Management Guide

"> **Two copies, kept in sync.** This guide exists as the agent skill at
> `skills/osler-content-authoring/SKILL.md` and as the docs mirror at
> `docs/skills/osler-content-authoring.md`. Update BOTH in the same commit;
> `npm run audit:docs-drift` fails when their bodies diverge.

This skill provides complete schemas, authoring patterns, question-quality rules (§6), markdown, figure and explanation rules (§7-§9), MCP tool workflows, safety safeguards, and edge-case handling for creating and managing Osler medical education content.

---

## 1. Engine Content Schemas

### A. Quiz Engine (`quiz`)
- **Canonical File**: `questions.json`
- **Location**: `content-files/qbank/<category>/<deck-name>/questions.json`
- **Schema**:
```json
{
  "title": "ECG Interpretation — Ischemic Changes",
  "meta": {
    "description": "High-yield ECG cases focusing on STEMI equivalents and ischemia",
    "lang": "en",
    "tags": ["Cardiology", "ECG", "STEMI"]
  },
  "questions": [
    {
      "id": "q-ecg-01",
      "question": "A 54-year-old man presents with 1 hour of chest pressure. ECG shows 2mm ST depression in V1-V3 with tall R waves and upright T waves. What is the most likely diagnosis?",
      "options": [
        "Anterior STEMI",
        "True Posterior STEMI",
        "Inferior STEMI",
        "Acute Pericarditis",
        "Left Bundle Branch Block"
      ],
      "correct": 1,
      "explanation": "ST depressions in V1-V3 with tall R waves and upright T waves represent reciprocal changes of an acute posterior STEMI (LCx or RCA occlusion). Posterior leads V7-V9 should be obtained.",
      "difficulty": 3,
      "tags": ["ECG", "STEMI"]
    }
  ]
}
```
- `correct` is zero-based index (0 to 4).
- Standard question format has 5 options.
- **Chapters (optional)**: any quiz pack may carry a top-level `chapters` array — see §Mixed Packs for the chapter schema. Sessions let students filter by chapter.
- **House standard — 20-question blocks (DEFAULT)**: every new or rewritten quiz pack follows the Block system unless explicitly told otherwise (already applied across the live library). ≤ 20 questions → NO `chapters` array. > 20 → `ceil(n/20)` blocks of up to 20 in array order: `{ "id": "block-N", "title": "Block N", "start": <1-based first>, "end": <1-based last> }`, sequential/contiguous/gapless covering 1..n, last block taking the remainder (e.g. 74 questions → 1–20, 21–40, 41–60, 61–74). Never topical chapter names on a block pack; never a chapter-free pack over 20.
- **Images**: `images` / `explanationImages` accept a `ContentImage`, an array, or bare strings. Bare filenames resolve against the pack's `images/` subfolder; absolute `https://` (or protocol-relative `//`) CDN URLs and `data:image/…` URIs pass through. HTML `<img src="…">` in rich text works too.
- A quiz pack may also carry a top-level `prompts` array (written cross-questions). A pack with both MCQ and written content is typed `mixed` (auto-detected).
- A quiz pack needs at least one of `questions` or `emqs`.

#### EMQ sets (`emqs` — quiz / bank / mixed)
- **Location**: top-level `emqs` array in the same file (`questions.json` or `mixed.json`).
- **Schema**:
```json
{
  "emqs": [
    {
      "id": "emq-chest-pain-01",
      "theme": "Causes of acute chest pain",
      "instruction": "For each scenario, choose the single most likely diagnosis. Each option may be used once, more than once, or not at all.",
      "options": ["Aortic dissection", "Acute STEMI", "Pulmonary embolism", "Tension pneumothorax", "Oesophageal rupture", "Acute pericarditis"],
      "stems": [
        {
          "id": "emq-chest-pain-01-s1",
          "question": "A 58-year-old hypertensive man with sudden tearing chest pain radiating to the back…",
          "correct": 0,
          "explanation": "Tearing pain with inter-arm BP differential is classic for aortic dissection."
        },
        {
          "id": "emq-chest-pain-01-s2",
          "question": "A 45-year-old man with crushing retrosternal pain and ST elevation in II, III, aVF…",
          "correct": 1,
          "explanation": "Inferior ST elevation with crushing pain is an acute STEMI until proven otherwise."
        }
      ]
    }
  ]
}
```
- One shared `options` list (minimum 4, typically 6–12 homogeneous options) answers every stem in `stems` (minimum 2 stems per set). Each stem scores 1 point — like a passage sub-question, it renders as its own MCQ in the session, linked to its siblings under a theme banner.
- `correct` is the zero-based index into the set's `options` (NOT a letter). `instruction` is optional — when omitted the player shows the standard reuse sentence.
- A stem may carry its own `images` / `explanationImages` / `tags` / `difficulty`, falling back to the set-level value. `chapter` / `chapterId` work on sets and stems.
- **Blocks**: stems count as items in pool order (quiz → `questions` then EMQ stems in set order; bank → passage sub-questions, flat `questions`, then EMQ stems; mixed → passages, questions, EMQ stems, prompts). The set itself is never an item.
- **Validation** (`validate_content`): needs at least one of `questions`/`emqs` (quiz) or `passages`/`questions`/`emqs` (bank); duplicate options and duplicate stem ids are rejected. `bulk_validate` reports `emqSets` / `emqStems` counts.

---

### B. Question Bank (`bank`)
- **Canonical File**: `questions.json`
- **Location**: `content-files/qbank/<category>/<deck-name>/questions.json`
- **Schema**:
```json
{
  "title": "Aortic Syndromes & Acute Chest Pain",
  "passages": [
    {
      "id": "p1",
      "content": "A 62-year-old female with long-standing hypertension presents with sudden-onset tearing chest pain radiating to her back. Blood pressure is 180/100 mmHg in the right arm and 140/85 mmHg in the left arm.",
      "questions": [
        {
          "id": "q1_1",
          "question": "What is the initial diagnostic test of choice in a hemodynamically stable patient?",
          "options": [
            "Transthoracic Echocardiogram",
            "Contrast-Enhanced Chest CT Angiography",
            "Cardiac MRI",
            "Coronary Angiography"
          ],
          "correct": 1,
          "explanation": "CT angiography of the chest is the most rapid and accurate diagnostic modality for acute aortic dissection in stable patients."
        }
      ]
    }
  ]
}
```
- Banks may also carry flat top-level `questions` (no passage), EMQ `emqs` sets (see EMQ sets above), and/or `prompts` (written cross-questions), plus an optional top-level `chapters` array — see §Mixed Packs. A pack with both MCQ and written content is typed `mixed` (auto-detected). A bank pack needs at least one of `passages`, `questions`, or `emqs`.

---

### C. Flashcard Engine (`flashcard`)
- **Canonical File**: `cards.json`
- **Location**: `content-files/flashcard/<category>/<deck-name>/cards.json`
- **Schema**:
```json
{
  "title": "Cardiology High-Yield Pearls",
  "meta": { "lang": "en", "tags": ["Cardiology"] },
  "cards": [
    {
      "id": "c-01",
      "front": "What is the classic diagnostic murmur of Aortic Regurgitation?",
      "back": "Early diastolic decrescendo high-pitched murmur heard best at the left 3rd/4th intercostal space with the patient sitting up and leaning forward in full expiration."
    },
    {
      "id": "c-02",
      "type": "cloze",
      "text": "The classic ECG finding in acute pericarditis is {{c1::diffuse concave-upward ST elevation::ST change}} with {{c2::PR depression::PR change}} in lead II, and {{c3::PR elevation::reciprocal}} in lead aVR."
    }
  ]
}
```

---

### D. OSCE Stations (`osce`)
- **Canonical File**: `stations.json`
- **Location**: `content-files/osce/<category>/<deck-name>/stations.json`
- **Schema**:
```json
{
  "title": "Emergency Medicine Clinical Encounters",
  "meta": { "lang": "en" },
  "stations": [
    {
      "id": "osce-dka-01",
      "title": "Management of Severe DKA",
      "specialty": "Endocrinology / Emergency",
      "difficulty": "hard",
      "type": "management",
      "time": 10,
      "task": "Evaluate the patient's labs, formulate a diagnosis, and outline the first 4 hours of fluid and insulin management.",
      "patient": {
        "name": "Sarah Ahmed",
        "age": 24,
        "gender": "Female",
        "chiefComplaint": "Nausea, vomiting, deep rapid breathing, abdominal pain",
        "vitalSigns": { "bp": "94/60", "hr": 118, "rr": 28, "temp": "37.1C", "spo2": "99%" }
      },
      "hiddenProfile": {
        "labs": "Glucose 480 mg/dL, pH 7.15, HCO3 9 mEq/L, Anion gap 24, K+ 4.8 mEq/L, Ketones positive",
        "medicalHistory": "Type 1 Diabetes, ran out of insulin 2 days ago"
      },
      "rubric": [
        { "id": "r1", "label": "Identified Diabetic Ketoacidosis with severe acidemia", "points": 2 },
        { "id": "r2", "label": "Ordered 0.9% Normal Saline 1-1.5 L/hr for initial resuscitation", "points": 3 },
        { "id": "r3", "label": "Initiated regular insulin IV infusion at 0.1 U/kg/hr after confirming K+ >= 3.3", "points": 3 },
        { "id": "r4", "label": "Monitored potassium and added IV KCl once K+ falls below 5.2 mEq/L", "points": 2 }
      ]
    }
  ]
}
```

---

### E. Written Clinical Prompts (`written`)
- **Canonical File**: `prompts.json`
- **Location**: `content-files/qbank/<category>/<deck-name>/prompts.json`
- **Schema**:
```json
{
  "title": "Critical Care Written Cases",
  "prompts": [
    {
      "id": "wp1",
      "prompt": "Outline the diagnostic criteria and initial fluid resuscitation protocol for severe diabetic ketoacidosis (DKA).",
      "modelAnswer": "DKA criteria: Hyperglycemia >200 mg/dL, arterial pH <7.3, serum bicarbonate <15 mEq/L, ketonemia. Resuscitation: Initial 0.9% isotonic saline at 1000 mL/hr...",
      "rubric": [
        { "id": "r1", "criterion": "Identified biochemical criteria (pH, HCO3, glucose, ketones)", "maxPoints": 5 },
        { "id": "r2", "criterion": "Specified 0.9% normal saline initial fluid rate and potassium replacement rules", "maxPoints": 5 }
      ]
    }
  ]
}
```
- Written packs may also carry an optional top-level `chapters` array and/or MCQ `questions` — see §Mixed Packs.
- **House standard — 20-question blocks (DEFAULT)**: same rule as quiz packs. ≤ 20 prompts → chapter-free; > 20 → `Block N` chapters over the prompts in array order (`{ "id": "block-N", "title": "Block N", "start", "end" }`, 1-based, contiguous, last block takes the remainder).

---

### F. Mixed Packs — MCQ + Written with Chapters (`mixed`)
- **Canonical File**: `mixed.json` (any `.json` name works; type is auto-detected)
- **Location**: `content-files/qbank/<category>/<deck-name>/mixed.json`
- **Rule**: a pack holding MCQ content (`questions` and/or `passages`) alongside written `prompts` is typed `"mixed"` — set `"type": "mixed"` explicitly or let the loader/manifest generator auto-detect it.
- **Schema**:
```json
{
  "title": "Cardiology Mixed Pack",
  "meta": { "lang": "en", "tags": ["Cardiology"] },
  "type": "mixed",
  "chapters": [
    { "id": "ch-arr", "title": "Arrhythmias", "start": 1, "end": 20 },
    { "id": "ch-hf", "title": "Heart Failure", "questionIds": ["q-hf-01", "w-hf-01"] }
  ],
  "questions": [
    {
      "id": "q-hf-01",
      "question": "Which finding…?",
      "options": ["A", "B", "C", "D", "E"],
      "correct": 2,
      "explanation": "…",
      "difficulty": 3,
      "tags": ["Cardiology"]
    }
  ],
  "prompts": [
    {
      "id": "w-hf-01",
      "prompt": "Describe the management of acute decompensated heart failure.",
      "rubric": ["Identifies immediate stabilization", "Mentions vasodilators if hypertensive"],
      "modelAnswer": "Initial stabilization involves…"
    }
  ]
}
```
- **Chapter schema** (`ContentChapter`): `{ id, title, description? }` plus ONE addressing mode:
  - 1-based question index ranges: `start`/`end`, `from`/`to`, or `range: "1-40"` (also accepts `"q1-q40"` and en/em dashes),
  - explicit `questionIds: [...]` and/or `passageIds: [...]`,
  - or per-question `chapter` / `chapterId` fields (also works without a root `chapters` array — distinct values become filter chips).
- **Session behavior**: each question renders by shape (`correct >= 0` → MCQ, otherwise written). The launch dialog offers chapter multi-select; the Create tab adds chapter + question-type (MCQ/written) + difficulty (easy ≤2 / medium 3 / hard ≥4 on the 1–5 scale) filters.
- **Validation** (`validate_content` with `contentType: "mixed"`): requires at least one of `questions`/`passages`/`emqs`/`prompts`, requires BOTH MCQ content (`questions`, `passages`, and/or `emqs`) and written `prompts`, and requires `chapters` to be an array when present.

---

### G. Video Lessons (`video`)
- **Canonical File**: `videos.json`
- **Location**: `content-files/videos/<category>/<deck-name>/videos.json`
- **Schema**:
```json
{
  "title": "Cardiology Clinical Video Series",
  "videos": [
    {
      "id": "v1",
      "title": "Approach to Wide Complex Tachycardia",
      "duration": 420,
      "source": { "type": "youtube", "id": "dQw4w9WgXcQ" }
    }
  ]
}
```

---

### H. Library Articles with HTML & Sidecar Metadata (`library`)
- **Canonical File**: `<slug>.md` or `<slug>.html`
- **Sidecar File**: `<slug>.meta.json` (always placed right next to the article file)
- **Location**: `content-files/library/<specialty>/<subtopic>/<slug>.md`

#### Sidecar Meta Format (`<slug>.meta.json`):
```json
{
  "title": "Heart Failure with Reduced Ejection Fraction (HFrEF)",
  "specialty": "Cardiology",
  "system": "Cardiovascular",
  "readTimeMin": 12,
  "tags": ["Heart Failure", "HFrEF", "GDMT", "Cardiology"],
  "lang": "en"
}
```

#### Markdown / HTML Article Body Features:
1. **Interactive Mermaid Diagrams**:
   ```markdown
   ```mermaid
   graph TD
     A[Suspicion of HFrEF] --> B[Transthoracic Echocardiogram]
     B -->|LVEF <= 40%| C[Initiate 4-Pillar GDMT]
     C --> D[ARNI/ACEi + Beta-blocker + MRA + SGLT2i]
   ```
   ```
2. **Expandable Clinical Pearls**:
   ```html
   <details>
     <summary><strong>Clinical Pearl: ARNI Initiation Rule</strong></summary>
     <p>Always allow a 36-hour washout period when switching from an ACE inhibitor to an ARNI (Sacubitril/Valsartan) to prevent severe angioedema.</p>
   </details>
   ```
3. **Local Pack Images**:
   - Place images in `images/` within the pack directory.
   - Reference simply as `![Cardiac Remodeling](images/remodeling.png)` or `<img src="images/remodeling.png" alt="Remodeling">`.

---

---

### I. Exam Packs (`exam`) — proctored, server-graded exams

- **Canonical File**: `questions.json` (draft slot only — exam packs are NEVER
  published to the public content routes; the answer key must not leak)
- **Location**: `content-files/qbank/<category>/<deck-name>/questions.json`
  with `"type": "exam"` — scheduled through **Admin → Exams**, not the QBank.
- **Schema** — all four item kinds may be mixed freely in one pack:
```json
{
  "title": "Cardiology Midterm",
  "type": "exam",
  "questions": [                                   // MCQ — auto-graded
    { "id": "q1", "question": "Stem…", "options": ["A", "B", "C"], "correct": 1, "explanation": "…", "images": [{ "src": "images/ecg.svg" }] }
  ],
  "emqs": [                                        // Extended matching — each stem auto-graded against the shared options
    { "id": "set-1", "theme": "Causes of chest pain", "instruction": "Each option may be used once, more than once, or not at all.",
      "options": ["MI", "PE", "Pericarditis"],
      "stems": [ { "id": "e1", "question": "Stem…", "correct": 0 } ] }
  ],
  "passages": [                                    // Case vignette — each sub-question carries the passage
    { "id": "p1", "content": "A 58-year-old man…", "images": [{ "src": "images/cxr.svg" }],
      "questions": [ { "id": "pq1", "question": "Next best step?", "options": ["ECG", "CXR"], "correct": 0 } ] }
  ],
  "prompts": [                                     // Written — manually graded; model answer + rubric NEVER leave the server
    { "id": "w1", "prompt": "Explain the pathophysiology…", "modelAnswer": "…", "rubric": ["mentions plaque rupture"], "wordLimit": 200 }
  ]
}
```
- **Rules**: every item `id` unique across all kinds; MCQ/EMQ/passage items
  need `correct` (0-based option index); written prompts have no key — they
  are graded by an admin (or the grading export/import pipeline) against
  `modelAnswer` + `rubric`; images resolve exactly like quiz packs
  (`images/<name>` beside the JSON).
- **Lifecycle**: author draft → Admin → Exams → *New exam* (duration, tries,
  window, release policy/schedule, email-on-release, review visibility,
  pass mark, shuffle questions, shuffle answer choices) → students run it
  under a server-issued deadline →
  grading (auto + written queue) → release → optionally *Convert & publish*
  back to a normal quiz/bank pack.

## 2. MCP Server Tool Suite & Privilege Model

### Privilege Tiers:
- **`content_admin`**: Draft creation, asset management, schema validation, submission to review queue. Cannot publish directly.
- **`admin`**: Full production write access. Direct publishing, live student file hotfixes, unpublishing, deletion, sidecar updates, and platform site configuration.

### Tool Catalog:
| Tool Name | Scope | Purpose |
|---|---|---|
| `get_instance_overview` | All | Session orientation: token scope, counts by status/engine, pending total, content version stamp |
| `get_content_version` | All | Read the current content freshness version stamp |
| `search_content` | All | Find packs by title (plus `contentType`/`status`/`language`/`limit` filters) |
| `list_content_objects` | All | Filtered object listing by status/contentType/language |
| `get_content_object` | All | One object in full (body capped at 20000 chars by default; `maxChars: 0` = full body) |
| `bulk_get_content_objects` | All | Up to 50 objects in one call (same 20000-char default cap) |
| `get_object_diff` | All | Draft / pending / published side by side (20000-char slots; pass `maxChars 0` for full text) |
| `validate_content` | All | Validate a body against its engine schema (all 8 types incl. `mixed`) |
| `bulk_validate` | All | Up to 20 STORED drafts: per-pack validity + content counts (questions/cards/stations/…) |
| `create_content_draft` / `create_content_pack` | All | Create one object / one pack (batch create + assets + optional submit/publish) |
| `update_draft_body` | All | Update a draft's JSON or markdown body (optimistic `expectedUpdatedAt`) |
| `bulk_create_content_packs` | All | Up to 10 packs in one call; per-item ownership enforced |
| `bulk_update_draft_bodies` / `bulk_submit_for_review` | All | Up to 20 bodies / submissions; per-item ownership enforced |
| `duplicate_content_object` | All | Remix any readable pack into your own draft (body + assets copied, always unsubmitted). Passes `maxChars 0` internally — full body always copied |
| `submit_for_review` | All | Snapshot draft to the pending review queue |
| `export_content_packs` / `import_content_packs` | All | Offline round-trip bundle (up to 10 packs): editable draft bodies + updatedAt tokens; import updates by id/publishedKey, creates the rest; `dryRun` previews |
| `upload_asset` / `delete_asset` | All | Put / remove one asset file (image, audio, diagram) inside a pack's storage: `path` is pack-relative (`images/fig-1.png`), payload is a base64 `dataUri` (or `text` for textual assets) |
| `stage_upload` / `list_uploads` / `delete_upload` | Authoring | Stage a FILE instead of pasting its bytes: `stage_upload { filename, text }` (or a `dataUri`) returns an `uploadId`; `list_uploads` shows what is staged; `delete_upload` removes one (two-step confirm). Every body-taking tool then accepts `bodyUploadId` instead of inline text, and assets accept `uploadId` — a big .json pack never travels through the conversation. With shell access, `POST /v1/mcp/upload` (multipart `file` field, or a raw body with `?filename=`) stages the same bytes directly from disk |
| `download_folder` | All | Pull a whole `content-files/` (or `content-staging/`) folder tree as data URIs — bounded (200 files / 15 MB per call), oversized/failed files are reported as skipped. Pair with `upload_asset` / `import_content_packs` to push edited trees back |
| `read_content_file` | All | Read a published student file (returns WHOLE-file `bodySha1`; `jsonPointer` slices big JSON) |
| `list_content_files` / `get_content_manifest` | All | List published student-facing R2 keys / fetch a category manifest |
| `get_article_details` | All | Fetch an article's markdown/HTML body plus its sidecar metadata |
| `parse_pdf` | All | Raw page text of an uploaded PDF — for verifying a verbatim transcription or parsing an unrecognized layout |
| `list_tickets` / `get_ticket` / `update_ticket` | Admin (get all: read) | Support-ticket triage: list → full report + attached interaction context → set state + reply |
| `publish_content` | Admin | Publish draft/pending object to live student files (repoints `published_r2_key` to the object's `target_path` — see §3) |
| `approve_content` / `reject_content` (also `bulk_*`) | Admin | Review queue decisions (reject requires a per-item reason) |
| `unpublish_content` | Admin | Retract a published object back to draft |
| `delete_content_object` (+ `bulk_*`, up to 20) | Admin | Permanent delete with two-step confirm token; published items skipped inline for non-admin scopes |
| `update_published_content` / `patch_published_content` | Admin | Hotfix the live student file with optimistic concurrency (`expectedCurrentBody` = the `bodySha1` from `read_content_file`). `patch_*` is the surgical twin: JSON-pointer `set`/`remove` or unique-checked `replace`, opinion-free, echoes the new `bodySha1` |
| `sync_draft_from_published` | Admin | Heal a stale draft slot from the live file (required after any hotfix, before the next publish) |
| `update_article_metadata` | Admin | Rewrite the sidecar `<slug>.meta.json` without touching the body |
| `verify_prefix` → `adopt_folder` / `backfill_folder` + `regenerate_manifest_folder` / `copy_prefix` | Admin | rclone-first bulk ingest: verify an uploaded prefix, adopt it into managed objects + folder manifest (re-call until `complete: true` — every run is budget-bounded, `complete:false` means work remains), or server-side copy |
| `read_config` / `update_config` | Admin | Platform site configuration (`_osler.config.json`) |
| `get_audit_trail`, `get_analytics_overview`, `get_js_errors` | Admin | Review action logs; traffic/health aggregates; grouped client-side JS errors |
| `smart_update_manifest` | All | Trigger the incremental category-manifest diff (runs automatically on every publish) |

---

## 3. Safety Safeguards & Best Practices

1. **Two-Step Confirmation for Permanent Deletion (`delete_content_object`)**:
   - Calling `delete_content_object` without `confirm: true` returns a complete damage report and a deterministic `continueToken`.
   - Re-call with `"confirm": true` and `"continueToken": "<token>"` to execute the deletion.
   - If the object ID changes, the token is invalidated, preventing race conditions or accidental deletions.

2. **Optimistic Concurrency on Live Hotfixes (`update_published_content`)**:
   - Always read the current file first using `read_content_file`.
   - Pass the returned `bodySha1` string as `expectedCurrentBody` in `update_published_content`.
   - If another admin or process modified the file concurrently, the update is safely rejected rather than overwriting changes.

3. **Instant Manifest Freshness & Cache-Busting**:
   - Whenever content is published, unpublished, deleted, or edited, the smart diff engine updates category manifests and advances `/v1/content-version`.
   - Student web clients poll `/v1/content-version` and automatically cache-bust manifest URLs with `?v=<stamp>`, so students see new content immediately without requiring a hard refresh.

4. **Verbatim-First Parsing (default unless told otherwise)**:
   - Transcribe stems, options, correct letters, and explanations EXACTLY as printed — no paraphrasing, no reordering options, no completing truncated sentences from knowledge.
   - `correct` comes from the source answer key only, never inference; missing/ambiguous keys stay unresolved and flagged until resolved against the source.
   - Preserve source order with sequential ids. Compose or alter content only on explicit instruction ("author", "translate", "rewrite").
   - Parsing is best-effort: read returned `warnings` and fix every flagged item before uploading; when a PDF's layout is unrecognized (e.g. scanned pages return no text) run `parse_pdf` and transcribe from the raw page text yourself.

5. **Write via draft → publish; never hotfix-first**:
   - `publish_content` republishes to the object's `target_path` and REPOINTS `published_r2_key` there — publishing an object whose target differs from its live key silently MOVES the pack. Verify target keys before publishing; move deliberately (unpublish → set target path → publish), never via a stale target.
   - `update_published_content` hotfixes only the student file while editors read the object's published slot — a hotfix-first edit always diverges editors from students. Prefer the draft → review pipeline; if a hotfix is unavoidable, follow it with `sync_draft_from_published` so the next publish doesn't fail or regress it.

---

## 4. Rich Text & Markdown Support (per field)

Osler renders question content through three paths: the full GFM pipeline (stems, options, explanations, passages, written prompts, exhibits), a narrow synchronous subset used for flashcards, previews and the first frame, and plain text (OSCE). Knowing which one a field uses is the difference between content that renders and content that shows raw pipes.

### A. Full-pipeline fields (stems, options, explanations, passages, prompts, exhibits)

Question stems, options, explanations, passage `content`, written `prompt`s and exhibit content render through **the same full GFM pipeline Library articles use** (`renderFullMarkdown` in `src/lib/osler/markdown-render.ts`: remark-parse → remark-gfm → remark-rehype → rehype-raw → rehype-sanitize → rehype-stringify, with KaTeX for math). Headings, lists, tables, blockquotes, footnotes, strikethrough, task lists, autolinks and `$…$` math all work.

A hand-rolled subset (`renderRichText` in `src/lib/osler/richtext.ts`) paints the **first frame** while that pipeline chunk loads. It handles bold, italic, inline code, links, images, tables and line breaks only; it strips heading hashes and math delimiters so nothing flashes as raw source. Author for the full render and treat the subset as the floor.

| Syntax | Stems, options, explanations, passages, prompts, exhibits | Flashcards (`renderCardMarkdown`, subset only) |
|---|---|---|
| `**bold**`, `*italic*` / `_italic_` | ✅ | ✅ |
| `` `inline code` `` | ✅ | ✅ |
| `~~strikethrough~~` | ✅ | ❌ shows literal `~~` |
| `[label](https://…)` | ✅ a link; bare URLs autolink; `mailto:` works. No `target`, so it navigates the current tab (§7 B) | ✅ for http(s) |
| `#` / `##` / `###` headings | ✅ h1–h3 are styled serif headings | ❌ literal `#` |
| `-` / `1.` lists, nested | ✅ | ❌ literal dashes and numbers |
| `> ` blockquote | ✅ rendered as a callout (left border, italic, muted) | ❌ literal `>` |
| ```` ``` ```` code fences | ✅ | ❌ literal backticks |
| GFM tables | ✅ aligned columns, cells wrap, `\|` escapes a pipe | ✅ (the subset renders tables too) |
| Footnotes `[^1]` | ✅ collapsed into a list at the end | ❌ |
| `$…$` / `$$…$$` math | ✅ KaTeX | ❌ literal `$` |
| `<details>` / `<summary>` | ✅ | ❌ escaped and shown as text |
| `<sup>` / `<sub>` | ✅ | ❌ escaped |
| `![alt](src)` and `<img src>` | ✅ resolved against the pack folder (§5) | ✅ |
| `style=` / `class=` on any element | ❌ stripped (only table cells keep `style`) | ❌ shown as text |

- **Flashcards are the exception to the whole table's first column.** Card faces (`front`, `back`, cloze `text`, `extra`) render through the subset only (`renderCardMarkdown` in `src/lib/osler/flashcard-render.ts`), as do tracker and support-ticket previews and the Anki export. A card face written with a list, a heading or math shows that markdown as literal text.
- **OSCE station fields, including `task`, are PLAIN text**: author plain sentences, no markdown.
- Authoring rules for these fields, and the constructs that silently fail, are in §7.

### B. The full pipeline — Library articles (`.md`)

Library articles run the remark/rehype pipeline (frontmatter + full GFM markdown → `.library-article` HTML):

- The same unified stack as §A, plus what the article surface adds: the callout and mermaid plugins below, article-relative image resolution, and editorial typography.
- **Blockquotes become callouts** when the first line carries an Obsidian-style marker: `> [!tip] Custom Title`, also `[!question]`, `[!pearl]`, `[!exam-alert]`, `[!mnemonic]`, plus the standard set (`note`, `abstract`/`summary`/`tldr`, `info`, `success`/`check`, `warning`/`caution`, `danger`/`error`, `failure`, `bug`, `example`, `quote`). Aliases accepted; the marker's optional remainder becomes the callout title.
- **Mermaid diagrams**: fenced ` ```mermaid ` blocks render as interactive diagrams.
- **`<details>/<summary>`** for expandable clinical pearls.
- Images: `![alt](images/file.png)` (see §5).
- Editorial typography is applied automatically (hanging punctuation, balanced headings, lead-paragraph emphasis, pull quotes, refined code and strong) — author plain markdown; do not hand-style.

### C. Rendering safety contract

In the full pipeline, authored HTML is parsed (`rehype-raw`) and then sanitized (`rehype-sanitize`, the library's default schema plus the table tags, `del`, `input`, `style`/`align` on `th`/`td`, `loading`/`decoding` on `img`, and `data:` as an allowed image `src`). What that means for an author:

- `<details>`, `<summary>`, `<br>`, `<sup>`, `<sub>` survive. `class` and `style` are stripped everywhere except a table cell's `style`, so authored HTML cannot bring its own styling; `<script>`, `<iframe>`, `<font>` and friends are removed; a `javascript:` URL is dropped (a link keeps its text, an image keeps only its alt).
- Presentation comes from the app's CSS (`.osler-prose`), not from the author: bold is bold, italic is the accent colour in semibold, blockquotes are callouts, tables are bordered and wrap inside the card, images are rounded and tap-to-zoom.
- In the subset (flashcards, previews, the first frame) HTML other than `<img>` is escaped and shows as text.
- If a construct needs styling the pipeline does not have, restructure it (a table, a caption, a figure, a callout in an article). Do not fight it with HTML.

---

## 5. Image Support & Asset Pipelines

The resolution and upload mechanics live here; the authoring rules for figures are §8.

### A. Resolution contract (`src` semantics)

`ContentImage` (`{ src, alt?, caption? }`) and `FlashcardImage` share one resolution rule, applied everywhere (both custom-property paths and bare strings, and any `src` inside rich-text markup):

| Authored `src` | Resolves to |
|---|---|
| `ecg.png` (bare filename) | The pack's `images/` subfolder: `/osler-content/<category>/<pack-path>/images/ecg.png` |
| `images/fig-1.png` (relative path) | Same, verbatim relative to the pack folder |
| `/osler-content/…` (absolute path) | Returned untouched |
| `https://…` or `//cdn…` | Returned untouched (external CDN) |
| `data:image/png;base64,…` | Returned untouched (inline) |

- Pack assets LIVE in the pack folder's `images/` subfolder — that is the convention the manifest generator, the offline precache, and `resolveContentAsset` all agree on. Declaring the folder: leaf nodes may ship an `images: [...]` file list (filenames) so the manifest exposes them; re-run `npm run generate-manifests` locally (or `smart_update_manifest` on the worker) after adding images.
- **EMQ stems**: `images`/`explanationImages` fall back to the SET-level value when the stem omits them; a stem image overrides the set image.
- **Flashcards**: `front`/`back` accept `frontImage(s)` and `backImage(s)` (`FlashcardImage[]`), and markdown `![alt](src)` inline in the face text also renders. Cloze cards split per cloze index but SHARE the card's images.
- **Passages**: `images` sit alongside the passage text (answered questions inherit context by reading order, not position in the DOM).
- **Anki export**: basic + cloze decks export with images mapped to bare media filenames (`imageSrc` rewriter) so the `.txt` + media folder stays portable.

### B. Asset workflows (MCP)

1. **One-off image into a managed pack**: `upload_asset { id, path: "images/fig-1.png", dataUri: "data:image/png;base64,…" }` — `path` is RELATIVE to the pack root; the full R2 key is `<r2_key_base>/<path>`. `delete_asset` removes it; both stamp the object's `updated_at` (drafts use the usual optimistic save after).
2. **Bulk ingest / round-trip of a pack folder** (agent-authored, or received from rclone): `download_folder { prefix: "content-files/qbank/<cat>/<pack>" }` → edit bodies/data URIs locally → `upload_asset` per new asset + `import_content_packs` for the JSON. `download_folder` caps at 200 files / 15 MB per call and REPORTS skipped files — never assume silence meant inclusion.
3. **rclone-first bulk upload** (admin, instance-scale): upload the folder out-of-band into `content-files/`, then `verify_prefix` → `adopt_folder` (one-shot verify+adopt+manifest; re-call until `complete: true`, runs are budget-bounded) → `get_content_version` to confirm the stamp advanced.
4. **Sizing**: images should be web-sized before upload (packs precache wholly offline; a deck of 20 × 3MB photos makes a 60MB cold-warm). Prefer PNG for diagrams/ECGs, JPEG for photos, WebP where acceptable. Data URIs inline in JSON are capped by the 20000-char body-read defaults — keep inline URIs ONLY for tiny icons; real photos go through `images/` + `upload_asset`.

### C. Admin editor behavior

The editors resolve pack-relative images against the R2 key they are editing (draft assets under `content/<id>/images/`, published under the live key) via `resolveAsset` injection — so a draft's preview shows ITS assets, not the published file's. When authoring through MCP without the editor, assets belong in the pack folder you ARE publishing from; verify with `read_content_file` on one image key or `list_content_files` under the pack prefix.

---

## 6. Best practices for high-yield questions

These rules govern every item this skill **composes**: new packs, rewritten items, adapted remixes, and topic requests. A verbatim import keeps its source wording (§3 #4); this section is the checklist for what we write, and the standard to resolve an unreadable, ambiguous or unkeyed import against.

The user's rules come first and are not negotiable here: questions come **only from the curriculum**, repetition rates are the **real ones measured from the papers**, explanations carry **book-cropped figures** wherever a figure earns its place, and **MCQ only** where the user has asked for MCQ only. This section says how to execute those rules well. It never replaces them.

It is worth the discipline because a question bank is a learning intervention, not only a measurement. Practice testing is one of only two study techniques rated high-utility across learners, materials and retention intervals (Dunlosky et al. 2013), and test-enhanced learning holds across health professions education (BEME Guide No. 48). A badly written item teaches the wrong answer as efficiently as a good one teaches the right one.

### A. Item quality: ten checks every item passes

1. **One testing point per item.** Decide the single concept the item assesses before writing the stem; if two points are tangled, split them into two items. The testing point comes from the blueprint, not from whatever the vignette happens to contain. *(NBME Rule 1.)*
2. **Application, not recall of an isolated fact.** Put the fact inside a clinical or experimental scenario and ask for a decision. A one-line "which drug lowers preload" item measures recall only, and cannot reach the higher levels of Bloom's taxonomy. *(NBME Rule 2; Gottlieb et al. 2023.)*
3. **Cover test.** With the five options covered, a prepared learner must be able to answer from the stem and lead-in alone. If the item is only answerable once the options are visible, it is cueing recognition, not testing knowledge. *(NBME Rule 3; BMJ.)*
4. **Representative case, nothing decorative.** Build the vignette from a typical presentation for the learner's level, in a fixed order (age and sex, presenting complaint, history, examination, investigations), with every detail needed by some option and no detail included only because real life has it. Do not build an item around an atypical one-off patient: the item stops generalising. *(NBME Rule 2; BMJ stem structure; Gottlieb et al. on succinctness and cognitive load.)*
5. **Closed, positive, single-question lead-in.** "Which of the following is the most likely diagnosis?" not "The diagnosis is:". No "EXCEPT", no "least likely", no "which statement is correct": negatives add cognitive load and usually fail the cover test. *(NBME Rules 3 and 5; BMJ; Gottlieb et al.)*
6. **Five options, one domain, parallel form.** All options answer the same question (all diagnoses, or all next steps), in the same grammar, voice and tense, at similar length and specificity. The house count is five, the schema's standard and the format the mocks rehearse; write the fifth as a real misconception, never as filler. A sixth is allowed only where the domain is a closed list and dropping one would make the item arbitrary (§9 G) - a longer list that is merely possible is worse than five. If a fifth genuinely plausible option cannot be written, ship four and say so in the review note: the evidence says three options cost almost nothing psychometrically, so plausibility is the constraint and the count is not. *(NBME Rule 4; BMJ; Rodriguez 2005 via Gottlieb et al.)*
7. **One unambiguously best answer, defensible from the curriculum or a current guideline.** If two options are defensible, the item is broken, not hard. Never silently re-key a verbatim import: flag it (§3 #4). *(BMJ.)*
8. **No technical flaws.** Every item is re-read once for the flaw table below before it is submitted. Flaws add difficulty that has nothing to do with the testing point, or let a testwise learner answer without knowing the content. *(NBME Ch. 3; BMJ; Naidoo 2023.)*

   | Flaw | Fix |
   |---|---|
   | Vague frequency words ("usually", "often") | Replace with a number or a definite statement |
   | Absolute terms ("always", "never") in options | Remove; they mark the option as wrong |
   | Long, non-parallel or unevenly detailed options | Move shared wording into the lead-in; equalise length and detail |
   | Mixed numeric formats or overlapping ranges | One format, ordered, non-overlapping |
   | Grammatical cue (option does not fit the lead-in) | Closed lead-in; read every option directly after the stem |
   | Word repeated from stem in the key (clang clue) | Reword; or repeat the word in every option |
   | Collectively exhaustive subset of options | Replace one option so the subset no longer covers everything |
   | Convergence (key components appear most often) | Balance the terms across options |
   | "All of the above" / "None of the above" | Delete; write specific options |
   | Negative stem ("Each of the following EXCEPT") | Rewrite positive |

9. **Key position carries no information.** Order options alphabetically or numerically (or in one logical order the whole pack follows), spread the key across positions, and never place the key where a testwise learner expects it (middle of a numeric list, the longest option, the opposite pair). When the same item is served again, randomise option order. *(BMJ; Gottlieb et al.)*
10. **The explanation teaches.** Structure it as: why the key is right, tied to the discriminating feature in the vignette; why the wrong options fail, grouped by the reason they share (§9 B 6); the rule or guideline that settles it; and a book-cropped figure wherever a figure carries the point better than words. Aim the explanation at the next question on the topic, not at this one. *(Gottlieb et al.; BMJ explanation structure; per-option rationale is the commercial question-bank convention.)* An explanation is not decoration: practice without feedback can strengthen the wrong option, and multiple-choice practice without feedback has been shown to increase later intrusions of the false alternatives (Butler & Roediger 2008, summarised in Dunlosky et al. 2013).

### B. Difficulty: easy, medium and hard

- **Field and filter.** `difficulty` is an integer **1-5** on every MCQ (quiz question, EMQ stem, mixed question), rendered as `n/5`. The session filter buckets it **easy = 1-2, medium = 3, hard = 4-5** (§1). Author the integer: a word such as `"medium"` still filters, but the pool renders it as "medium/5".
- **Difficulty is set by reasoning steps and the closeness of the distractors, never by obscurity.** The scale:

  | Level | What the learner must do | Expected facility | Shape |
  |---|---|---|---|
  | 1-2 easy | Retrieve one fact and apply it in a familiar frame | ≥ 0.80 | One step; the key is obvious to anyone who studied the objective |
  | 3 medium | Interpret a finding, then decide; two options stay defensible until the last step | 0.50-0.80 | Two steps; the discriminating detail sits in the vignette |
  | 4-5 hard | Three or more steps, or a discrimination between near-identical options separated by one feature | < 0.50 | 5 = strong students still miss it often |

- **The bands are house bands over the literature's usable range**, not a natural law. Preferred facility is roughly 0.3-0.8 (Naidoo 2023), and items with p above .95 or below .30 carry little information about a cohort (NBME Ch. 4). An "easy" item that everyone gets right tells you nothing; keep it only where the objective needs a foothold.
- **Irrelevant difficulty is a defect, not a level.** Obscure content, missing data, tricky wording, long options, inconsistent units and negatives make an item hard for reasons unrelated to the testing point. A hard item is hard because the reasoning is hard. *(NBME Ch. 3.)*
- **The label is a prediction, and the data corrects it.** On an instance with real attempts, check the question-quality metrics (n ≥ 30 to judge, n ≥ 50 plus distractor evidence before calling a distractor dead) and relabel what the cohort disagrees with. Commercial question banks derive their difficulty ratings from student performance the same way; a label nobody validates is a guess.
- **Mix.** House default per pack: **25-35% easy, 45-55% medium, 15-25% hard**. Where the real paper's observed mix is known, that mix wins, because the pack is a rehearsal of that paper. Never ship an all-hard pack: it discriminates poorly and it teaches students that they are failing.
- **Difficulty is per item, not per pack.** The session filter only earns its place if the labels are honest.

### C. Versatility: one item, many uses

- **Tag every item with system and topic, and place it in a block or chapter.** Tags drive filtering, chapters drive sessions, and both make the item findable when a later pack needs it (§1 Blocks; §Mixed Packs).
- **Write the key as a concept, not a citation.** Not "as stated on page 412", and not an answer that depends on one book's figure. The item has to stay true when the source is reprinted or the cohort changes.
- **Keep the vignette representative (A.4)** so the item stays valid across cohorts and is not a one-off that only works for one sitting.
- **One vignette can carry several items:** diagnosis, next step, mechanism, complication. Write them as separate items with different lead-ins, never stacked into one stem, and never as near-duplicates of the same testing point.
- **EMQ:** agree the shared option list first (homogeneous, at least 4 by the schema, typically 6-12), then write the stems without the lead-in, then add the lead-in. That is the order the source practice recommends, and the only order that keeps the list unbiased by any single stem. Every stem still needs its own explanation.
- **Randomise option order when an item is served again** (repeat exposure, mastery retakes), so the answer is not remembered by position.
- **Make the explanation self-contained enough to serve as a flashcard back or a teaching note.** That is the second life of every item you write.
- **Avoid time-bound answers.** Where the answer depends on a guideline or a drug that will change, name the guideline in the explanation so the item can be re-checked. Re-check on the review cycle (every 2 years, sooner when the curriculum changes; Naidoo 2023).

### D. Coverage: the whole curriculum, weighted like the paper

- **Blueprint before writing.** List the curriculum's topics and objectives, then allocate items to them. A workable weighting is impact = frequency × implication: how often the condition appears, multiplied by how much it matters, with immediately life-threatening scoring highest. *(Naidoo 2023.)*
- **Real repetition rates set the repeated share.** Where the finals' measured repetition is known, it decides how much of the pack is repeated material; never inflate it. *(User's rule; the rates are measured from the papers being rehearsed, in the exam analysis that sits with the exam work.)*
- **One objective per item, recorded in tags, then count.** Every curriculum objective has at least one item, and no objective is weighted beyond its blueprint share. A coverage map is the deliverable, not a feeling.
- **Nothing from outside the curriculum.** An item whose answer is not in the curriculum is out, even if it is true and even if it is high-yield elsewhere. *(User's rule.)*
- **No near-duplicates.** Two items testing the same point in different words is one item with two ids: it inflates the count and misleads coverage. The analysis tool flags near-duplicates; clear those flags before submitting.
- **Every chapter and block gets items, and block slices stay contiguous over the combined pool order** (§1 Blocks; §10 conduct rule 5).
- **Review the coverage map, not the item count, before submitting.** N items that all test three topics is not coverage.

### E. Active recall: make the learner retrieve, not recognise

- **The cover test is the recall test (A.3).** If the learner can only answer by reading the options, the item measures recognition. Write the stem so the answer is formed before the options are read.
- **Spend the difficulty in the stem's reasoning, not in the options' trickiness.** A two-step vignette with clean options forces retrieval; a one-line stem with clever distractors tests test-taking.
- **Serve the same content in the format that demands more retrieval where the product allows it.** With corrective feedback, short-answer retrieval produced better long-term retention than multiple choice (Kang, McDermott & Roediger 2007); the explanation is the feedback that makes either format work. Keep MCQ for exam fidelity, and use written prompts and flashcards to add the harder retrieval.
- **Feedback is not optional.** The explanation is the intervention (A.10). Practice without it can teach the wrong answer.
- **Give the learner more than one meeting with the objective.** Spacing is the other high-utility technique (Dunlosky et al. 2013), and a bank can only space what it covers more than once (D). Do not duplicate items to achieve this: write distinct items on the same objective.
- **No recognition shortcuts.** No cueing by grammar, length, position, repeated words or convergence, and no "all/none of the above". Each of these lets a learner answer without retrieving (A.8).
- **Ask the question the learner will meet in practice:** "what is the most likely diagnosis", "what is the next step", "which finding is expected". Decisions, not definitions.

### F. Sources

- NBME, *Item-Writing Guide: Constructing Written Test Questions for the Health Sciences*, 6th ed., October 2024. Rules 1-5 (Ch. 5), technical flaws (Ch. 3), item analysis (Ch. 4). https://info.nbme.org/rs/552-QHC-046/images/NBME_Item-Writing-Guide.pdf
- Gottlieb M, Bailitz J, Fix M, Shappell E, Wagner MJ. Educator's blueprint: A how-to guide for developing high-quality multiple-choice questions. *AEM Educ Train*. 2023;7(1):e10836. https://pmc.ncbi.nlm.nih.gov/articles/PMC9873868/
- Hussain F, Smith P. Tips for clinicians on writing single best answer questions. *BMJ Careers*, updated 16 December 2024. https://www.bmj.com/careers/article/tips-for-clinicians-on-writing-single-best-answer-questions
- Naidoo M. The pearls and pitfalls of setting high-quality multiple choice questions for clinical medicine. *S Afr Fam Pract*. 2023;65(1):a5726. https://pmc.ncbi.nlm.nih.gov/articles/PMC10244925/
- Dunlosky J, Rawson KA, Marsh EJ, Nathan MJ, Willingham DT. Improving students' learning with effective learning techniques: promising directions from cognitive and educational psychology. *Psychol Sci Public Interest*. 2013;14(1):4-58. https://doi.org/10.1177/1529100612453266
- Kang SHK, McDermott KB, Roediger HL. Test format and corrective feedback modify the effect of testing on long-term retention. *Eur J Cogn Psychol*. 2007;19(4-5):528-558. https://doi.org/10.1080/09541440601056620
- Green ML, Moeller JJ, Spak JM. Test-enhanced learning in health professions education: a systematic review. BEME Guide No. 48. *Med Teach*. 2018;40(4):337-350. https://pubmed.ncbi.nlm.nih.gov/29390949/
- Rodriguez MC. Three options are optimal for multiple-choice items: a meta-analysis of 80 years of research. *Educ Meas Issues Pract*. 2005;24(2):3-13. https://doi.org/10.1111/j.1745-3992.2005.00006.x
- Commercial question-bank conventions checked (generic summary, no third-party content copied): physician-written items mapped to the NBME blueprint with every option explained and content kept current; psychometric review of difficulty and discrimination on every item; a difficulty rating derived from student performance; and a multi-reviewer editorial policy.

---

## 7. Writing markdown that renders

These rules were read off the two renderers, not off a markdown spec: `renderFullMarkdown` (`src/lib/osler/markdown-render.ts`) for stems, options, explanations, passages, prompts and exhibits, and `renderRichText` (`src/lib/osler/richtext.ts`) for flashcards, previews and the first frame. Where the two disagree, the rule names the field it applies to. Which fields use which renderer is §4 A.

### A. Structure

1. **A blank line is a paragraph. A single newline is a space.** The full render turns one newline inside a paragraph into whitespace, so `Line one\nLine two` reads as one sentence. Separate paragraphs with a blank line; where a line break must survive, end the line with `\` or with two spaces. Do not use `<br>`: it is literal text in a flashcard and in the first frame.
2. **Never put `---` or `===` on the line under a line of text.** That is a setext heading and turns the line above it into an `<h1>`/`<h2>`. A line of dashes on its own is a horizontal rule. If you want a separator, use a blank line.
3. **A line that starts with four spaces becomes a code block.** A pasted lab value or a wrapped line that keeps the source's indent turns into `<pre>` and loses its formatting. Strip the leading indent; inside a list, indent to the item's text, not four spaces from the page edge.
4. **Lists** use `- `, `* `, `+ `, `1. ` or `1) ` and nest with two to four spaces. They may follow a paragraph directly. A list item's continuation paragraph must be indented to the item's text.
5. **Headings work but are heavy**: `#` to `###` render in the serif heading face at 1.3/1.15/1.05 rem, and `####` to `######` get no house styling at all. Use at most one `###` in an explanation, never in a stem or an option; a bold lead-in does the job better. Headings do not render on a flashcard.
6. **A blockquote is a callout**: `> ` renders with a left border, italic and muted text. It suits one quoted guideline sentence or one pearl, not a paragraph.
7. **Code fences are for literal text only.** A fenced block inside a question reads as a bug; use a table for data.
8. **Footnotes render** (`[^1]` plus the definition), collapsed into a list at the end. The house style is an inline citation instead, because the reader is in a review card and a jump-to-footnote costs a scroll.

### B. Inline

9. **Bold is the emphasis tool.** `**…**` marks the discriminating feature. Italic is styled in the accent colour at semibold weight (`.osler-prose em`), so it reads as a highlight, not as a quiet aside: do not italicise book titles, drug names or whole sentences. `~~strike~~` works but is only for corrections.
10. **Links open in the current tab.** In the full render a link is a plain `<a href>` with no `target`, so tapping it navigates the student out of the session; only the first-frame subset opens a new tab. Prefer a written citation over a link in question content. Bare `https://` URLs autolink; `mailto:` links work.
11. **A relative path is a dead link.** `[see](images/fig.png)` becomes a link to a page that does not exist. Assets are images, not links (§8).
12. **Escape what markdown would eat**: `\*` for a literal asterisk, `\|` inside a table cell, `\$` for currency (see D). A backslash escape is removed by the renderer, which is the point.
13. **`<sup>` and `<sub>` work** in the full render: H₂O, x², organism names. They are escaped on a flashcard.
14. **`<details>` works in the full render** and is the one collapsible an author can use (an expandable differential). Put it on its own line with blank lines around it: used mid-sentence it splits the paragraph into fragments. It does not work on a flashcard.

### C. Tables

15. **A table needs a header row and a delimiter row.** Without the delimiter row the pipes render as raw text. Alignment is set with `:---`, `:---:` and `---:`; right-aligned numeric columns read best.
16. **Keep tables narrow and cells short.** The table is 100% of a phone-width card and every cell wraps on any character, so four columns is the practical maximum and long sentences in cells become a wall. Put the long explanation in the text, not in the table.
17. **`\|` escapes a pipe** inside a cell. Images and links work inside cells, and a numeric cell is right-aligned automatically in the first-frame subset.

### D. Math

18. **Math renders through KaTeX**: `$…$` inline, `$$…$$` display, and the LaTeX bracket forms `\(…\)` and `\[…\]` are lifted to the dollar forms. A bare `%` inside math is escaped for you.
19. **Escape currency as `\$`.** Two dollar signs on one line are a math span, so `$5 to $10` renders as a formula. Math does not render on a flashcard.

### E. What silently fails

| What the student sees | Cause | Fix |
|---|---|---|
| Raw pipes and dashes | Table with no delimiter row | Add the `---` delimiter row |
| A whole line turned into a heading | `---` or `===` under text | Blank line, or `***` for a rule |
| A monospaced block | A line indented four spaces | Indent two or three, or drop the indent |
| Text with visible `#`, `-`, `>`, `~~`, `$` | Field renders through the subset (flashcard, preview) | Rewrite without that syntax |
| A dead link | Relative path, or `javascript:` (href dropped, text kept) | Cite the source in text; use an image for an asset |
| A broken-image icon | `src` does not resolve in the pack folder | Check the `images/` listing or the manifest (§5) |
| Author styling ignored | `style`/`class` stripped by the sanitizer | Use the house surface (table, callout, caption) |
| A formula where currency was meant | Two `$` on one line | Escape as `\$` |
| A long URL running off the card | No `overflow-wrap` outside table cells | Link it, or shorten the visible text |
| An image that grows after load | Inline image has no height cap (the first frame caps it at 384px) | Put the figure in `images`/`explanationImages` (§8) |

### F. House style for question text

- **Stems**: one paragraph, plain sentences, no headings or lists, no bold except where a value must be seen (a critical lab result). Figures belong in `images`, not inline.
- **Options**: plain text. Markdown works, but a bold or italic option reads as a hint, and a table in an option is unreadable at option width.
- **Explanations**: the structure in §9; bold lead-ins instead of headings, a table for a differential or a drug list, a figure in `explanationImages`.
- **Keep the source's words.** On a verbatim import, markdown repairs are formatting, not content: never reword a stem to make the markdown neater (§3 #4).

---

## 8. Figures and diagrams

A figure is worth its bytes only when it carries something the text cannot: a finding (an ECG, a rash, a radiograph, a histology slide), a data panel whose numbers are the puzzle, or the one visual a concept needs. Anything else is noise in a pack that students precache whole (§5 B).

### A. Where a figure can sit

| Where it appears | Field | Displayed | Caption and alt | Use for |
|---|---|---|---|---|
| Above the stem | `images` on the question or EMQ stem | max 320px tall, centred, tap to zoom | `alt` + `caption` | the finding the item is about |
| Inside one option | `choiceImages[idx]`, index-aligned to `options` | max 200px tall | `alt` + `caption` | an option that *is* an image (one ECG per choice) |
| A supporting exhibit | `exhibits[]` (`image`, `html`, `table`, `document`, `audio`, `video`, `iframe`) | tab strip, max 420px | `title` is the tab label and the panel heading; an image exhibit takes only `src`, so it has no caption | a lab panel, a guideline PDF, a heart-sound clip |
| Inside the explanation | `explanationImages` | max 320px tall | `alt` + `caption` | the teaching figure (§9) |
| Inline in any rich-text field | `![alt](src)` | max-width 100%, **no height cap** | `alt` only | a figure inside a sentence or a table cell, rarely |

- **Prefer the image fields over inline markdown.** The fields cap the height, centre the figure, show a caption, and give a proper error card when the file is missing; an inline image has no height cap (a full-page crop renders at full width and enormous height), no caption, and a broken-image icon on failure. `choiceImages` is read by the player and the structured editor but is not declared in `types.ts`, so check it in the student preview before submitting.
- **Image exhibits are for supporting material, not for the question's own finding.** They sit behind a tab, which a student can miss; the finding the item tests belongs in `images`.

### B. Formats and sizes

- **Accepted**: png, jpg/jpeg, gif, webp, avif, bmp, svg, ico. The admin upload re-encodes raster png/jpg/bmp/ico to WebP at quality 0.92 when that makes the file smaller, and keeps the original otherwise.
- **Size for the slot, at 2×.** The card is about 360px wide on a phone, so a full-width figure wants roughly 720px of width to stay crisp; the 320px cap only limits tall images, and the lightbox shows the whole file. An option image wants about 400px. Much larger costs every student's precache and buys nothing.
- **Keep files web-sized** (§5 B): a 20-item pack with 3 MB photographs is a 60 MB cold start. A staged MCP upload is capped at 10 MB per file and a pack body at 2 MB.
- **The lightbox is the zoom.** Any image at least 64px opens full-screen on tap, so a crop can be tight and the detail is still reachable.

### C. Book crops

- **Crop to the figure and its legend.** Include every label, axis and arrow the legend refers to; exclude page numbers, headers, columns of neighbouring text, and anything from the facing page.
- **Never crop a neighbouring question or its answer.** A crop that leaks the answer key, a question number, or the answer to another item is a defect, not a cosmetic issue.
- **Keep it legible at its display size.** If the labels cannot be read in the card, crop tighter (the relevant leads of an ECG, one panel of a figure) or split it into two figures. Zooming is a fallback, not the plan.
- **Cite the source in the caption**: book, edition and page. That is the citation the explanation needs, and it makes the crop checkable.
- **Do not redraw unless asked.** A redrawn diagram is a new claim that needs its own review; a crop carries the book's authority.

### D. Alt text and captions

- **Write `alt` for every figure.** It is the screen-reader text and the lightbox label. Describe what the figure shows ("12-lead ECG with 2 mm ST elevation in V2–V4"), never "image" or the filename.
- **Write `caption` for every teaching figure.** It renders under the figure in small muted text: the source and the one-line takeaway ("Fig. 12-4, Harrison's 21e. Posterior STEMI: reciprocal ST depression in V1–V3.").
- **Captions exist only on `ContentImage`**, that is on `images`, `choiceImages`, `explanationImages` and an exhibit's `images`. A markdown image has alt only, and an image exhibit takes `src` alone.

### E. Referring to a figure in text

- **Name the figure by its subject, not its position.** The explanation's figures sit *below* the text in the review card and *above* it in the UrWorld view, and a stem's images sit above the stem. "The ECG below" is wrong half the time; "the ECG showing ST elevation in V2–V4" is right in both.
- **The stem must say what to look at** even when the finding is in the figure: "ECG obtained on arrival" or "the lesion shown". A figure with no sentence pointing at it is a figure the student will skip.
- **One figure per point.** Two figures that show the same thing make the student hunt for the difference.

### F. What goes wrong

| Symptom | Cause | Fix |
|---|---|---|
| Broken-image icon or the error card | `src` does not resolve in the pack's `images/` folder | Check the folder listing or the manifest; re-upload (§5) |
| A huge image that pushes the text off screen | Inline markdown image, no height cap | Move it to `explanationImages` or `images` |
| Caption missing | The image was authored inline, or as an exhibit `src` | Use the image array, or put the source in the explanation text |
| Unreadable labels on a phone | Crop too wide for the card | Crop tighter or split the figure |
| Figure duplicates the text | Decorative image | Delete it |
| Figure gives away the answer | A labelled diagram naming the diagnosis | Crop to the unlabelled finding, or replace it |
| Figure carries the whole testing point but the stem never mentions it | Missing pointer sentence | Name the figure in the stem |

---

## 9. Writing explanations

The explanation is the part of the item the student actually learns from: it is the feedback that makes practice testing work (§6 E), and an item without one can teach the wrong answer. It is also the only place the item can say why the other four options exist.

### A. Where it appears

- **Review card**: the explanation text, then `explanationImages` below it, then the item's tags.
- **UrWorld view**: the same text in the Explanation tab, with `explanationImages` above it.
- There is no separate objective, rationale or "why the others are wrong" field: the explanation field carries all of it — the objective included (§9 B 7) — in markdown (§7), at 14px in a card.
- No length limit exists in the code. Length is a reading-cost decision, not a technical one.

### B. The sequence that teaches

One shape carries an explanation well, in this order. It is a tool for teaching banks rather than a rule for every item (§9 G): best-of-five questions and direct questions keep their own structure, so use the sequence where the item is teaching something, not on every item.

1. **The answer as a clinical statement.** "A posterior STEMI shows reciprocal ST depression in V1–V3, not ST elevation." Never "B is correct": that restates the reveal and teaches nothing.
2. **The mechanism or defining rule**, with the term glossed in brackets — `(ie, …)` for a definition, `(eg, …)` for an example. A student who does not know the term cannot use the rule.
3. **The tie back to the vignette's discriminating feature.** Name the finding in *this* stem that makes the answer the answer, not the answer's general merits. "ST depression in V1–V3 with tall R waves localises the injury posteriorly" teaches; "C is the correct answer" does not.
4. **The clinical consequence.** What happens to the patient, or what the wrong answer would have cost. It is what makes the rule stick.
5. **A bullet list where the findings enumerate.** Three or more parallel findings read as bullets, not as a paragraph held together with semicolons.
6. **The wrong options, grouped by shared reason** (§9 C). One paragraph per *reason*, labelled "(Choices A, B, and E)", naming the shared error. A five-option item usually has two or three of these paragraphs, not four. The per-option test, applied to each option the paragraph covers: what it is, where it *would* be right, and the one feature here that rules it out. An option whose "where it would be right" you cannot state is filler: replace it rather than explain it. This is what turns a key check into a tutorial, and it is what the item-writing literature asks for (Gottlieb et al. 2023; BMJ).
7. **The objective and the source.** One to three sentences stating the transferable rule — readable on its own, without the vignette, and not this patient's answer — then the guideline, the book and page, or the mechanism. If the answer depends on a guideline that can change, name the guideline so the item can be re-checked (§6 C).

Bold the teaching point or the discriminating phrase, not whole sentences (§7 B). A table is the right shape for a differential, a drug list or a set of lab values; a figure is the right shape for a finding.

### C. Length

- **The band follows the pack, not the item.** A **mock-exam review pack** stays at **60–150 words for a five-option item**: one sentence of teaching point, one to three for the key, a clause per distractor, one for the rule. A **teaching bank** may go to about **350 words**, because its job is to teach the topic rather than to close a question.
- **Grouping the wrong options by shared reason is what keeps the length down.** Options that fail for the same reason are explained once, together, and labelled "(Choices A, B, and E)" — that is the commercial convention, not a paragraph per option — so a long explanation covers each *reason* once instead of restating itself five times. One clause per reason, not per option, whenever several options share one.
- **Go longer only when the content needs a table or a figure**, and never past the band's own ceiling: roughly 150 words in a mock-exam pack, 350 in a teaching bank. The card has no truncation, so a wall of text simply gets skipped, which loses the feedback entirely.
- **A figure does not replace text.** It supports the sentence that points at it.
- **The sequence in §9 B is a tool for teaching banks, not a rule for every item.** Best-of-five questions and direct questions keep their own structure; what they need is the teaching point and why the alternatives fail, not the full sequence.

### D. Figures inside an explanation

- **One figure, in `explanationImages`**, when it shows the discriminating feature: the book's figure, the ECG, the slide. It renders below the text in the review card and above it in the UrWorld view, so refer to it by subject, never by position (§8 E).
- **Caption it with the source and the point to look at** ("Fig. 12-4, Harrison's 21e. Note the reciprocal depression in V1–V3.").
- **A figure the text never mentions is noise**: say why it is there in the sentence that introduces it.
- **An exhibit is supporting material, not the finding.** `exhibits[]` sits behind a tab the student can miss: a table when the answer is a set of values or a comparison, a figure when the finding is visual, a chart when the relationship is the point. An exhibit that repeats the stem in a box is decoration. Refer to it by what to look at, never by tab position (§8 E).

### E. Failure modes

| Failure | Why it matters | Fix |
|---|---|---|
| Restating the answer ("C is correct because C…") | Teaches nothing the student did not just learn from the reveal | Lead with the teaching point |
| Dismissing the distractors in one line ("the others are incorrect") | The distractors are where the misconceptions live | One clause per reason, grouped by the options that share it (§9 C) |
| The right key explained with the wrong mechanism | Worse than no explanation: it installs a false rule | Check the mechanism against the source before writing |
| A distractor that is correct in another context, unaddressed | The student leaves believing two answers are right | Say why it is wrong *here* |
| A tangent beyond the curriculum | Teaches material the exam will not ask, and it is out of scope (§6 D) | Keep to what the item tests |
| Numbers without units or a reference range | Unreadable without the book open | Give the value, the unit and the range |
| Terminology that differs from the stem | The student has to translate mid-explanation | Use the stem's term, once |
| Justifying a key the source got wrong | It makes a wrong answer authoritative | Flag the key (§3 #4); never rationalise it |
| Explanation in a different language from the pack | Breaks the reading flow and the bidi layout | Match `meta.lang` |
| A figure with no sentence pointing at it | The student does not know why it is there | Name it in the text (§8 E) |

### F. EMQ stems

Each stem needs its own explanation even though the options are shared: why the chosen option fits *this* stem, and why the nearest other shared option does not. The set's shared options are a differential by design, so the explanation is where the discrimination between them is taught.

### G. The vignette, the lead-in and the options

The explanation is only as good as the item around it, and these are the parts an authoring agent gets wrong more often than the explanation itself.

- **The vignette.** Age and sex in the first three words ("A 58-year-old man…"), then the setting and tempo, then only the history that changes the answer, the examination findings that discriminate, and one investigation. Deliberately absent: the patient's name, "no known drug allergies", social history that does not bear on the answer, the name of the diagnosis, normal ranges, and any negative stem.
- **The lead-in** is the stem's last sentence: it ends in a question mark, is closed and positive, names the task rather than the topic, and binds to the vignette with "in this patient".
- **The options.** Five by default; a sixth only where the domain is a closed list and dropping one would make the item arbitrary. Parallel in form and length, one domain throughout, no "all of the above", no absolutes ("always", "never").
- **The objective.** One to three sentences stating the transferable rule, readable without the vignette — not a restatement of this patient's answer.

---

## 10. Authoring Workflows for Agents

### Workflow 1 — Verbatim import from a PDF (quiz/bank)
1. `parse_pdf` on the source (or read the returned text directly when the layout is standard); transcribe EXACTLY (see safeguard #4).
2. Resolve every `correct` against the inline `Answer: X` lines or the trailing key table; leave nothing inferred.
3. Build the body: house schema §1, sequential ids, `difficulty` (1–5) and `tags` carried from the source when present, **Block chapters when n > 20** (`{ id: "block-N", title: "Block N", start, end }`).
4. Image scan: if the PDF referenced figures, transcribe stems WITHOUT the figure and either (a) re-draw described figures as markdown tables, or (b) attach `images` when the user supplied files (upload via `upload_asset`, reference bare filenames).
5. `validate_content` with the exact `contentType` → fix every warning → `create_content_pack` (draft unless told to publish) → `submit_for_review` on content_admin scope.
6. Report: item counts, errors table (if any), `warnings` you resolved, and what you did NOT transcribe (missing key, unreadable page).

### Workflow 2 — Authoring a fresh pack (explicit instruction to compose)
Same shape as Workflow 1 but: write to §6 (the ten checks in A, the difficulty scale in B), so clinical-vignette stems, one-best-answer 5 options, explanations that teach the discriminating feature AND why the closest distractor is wrong (§9), tagged by system + topic, difficulty spread biased to the user's stage (preclinical → mostly 1–3; clerkship → 2–4) inside the mix §6 B sets, and EMQ sets when the user asks for pattern-recognition drills. Everything still flows through `validate_content` → draft → submit.

### Workflow 3 — Editing an existing pack
1. `get_content_object` (or `get_object_diff` to see all three slots side by side); note `updated_at`.
2. Apply surgical edits to the FULL body (never a partial overwrite) — update ids, keep chapters/blocks contiguous (re-slice Blocks if the item count changes; never rebalance to even them out).
3. `update_draft_body` with `expectedUpdatedAt` from step 1 — a stale token means someone edited concurrently: re-read, re-apply, never blind-write.
4. `validate_content` → `submit_for_review` (content_admin) or `publish_content` (admin, after verifying `target_path` matches the live key — §3 #5).

### Workflow 4 — Live hotfix (admin only, emergencies)
`read_content_file` → `patch_published_content` (JSON-pointer `set`/`remove`, or unique-checked `replace`; chain the echoed `bodySha1` for consecutive patches) → `sync_draft_from_published` on the owning object so its draft slot matches what students see. NEVER `update_published_content` without the reading first; NEVER leave draft and live diverging.

### Workflow 5 — Duplicate & adapt (remix)
`duplicate_content_object` on any readable pack (copies body + assets into a NEW unsubmitted draft) → edit that draft (Workflow 3) → submit. When adapting ANOTHER OWNER's pack, work only in your own copy.

### Workflow 6 — Mixed packs (MCQ + written) — the rubric contract
- Written prompts (`prompts[]`) carry rubrics in EITHER shape: object form `{ id, criterion, maxPoints }` (house schema, preferred) or legacy plain strings (`rubric: ["…", "…"]`). BOTH are valid and rendered — but PREFER objects when authoring: they survive grading math (per-criterion points) and admin diffs.
- A mixed pack NEEDS both MCQ content (`questions` and/or `passages` and/or `emqs`) and `prompts` — validate with `contentType: "mixed"`.
- Blocks over mixed pools count passages → questions → EMQ stems → prompts in THAT order (§1 Mixed).
- Session UI: each item renders by shape (`correct >= 0` → MCQ, else written); the written flow grades against the rubric + the optional `modelAnswer`.
- **The field is `modelAnswer`, not `sampleAnswer`.** The player reads `modelAnswer` only (`addWrittenPrompt` in `src/lib/osler/qbank-pool.ts`, rendered in `src/components/osler/qbank/written-engine.tsx`), and the admin editor writes `modelAnswer`. A pack authored with `sampleAnswer` stores fine, validates fine and then renders **no model answer** to students. Existing packs built before this fix carry the wrong field.

### Workflow 7 — Reindexing after disk-level changes (self-hosted/local)
Adding folders/files under `public/osler-content/` directly (not via MCP)? Re-run `npm run generate-manifests`. On the worker instance, prefer `adopt_folder`/`backfill_folder` + `regenerate_manifest_folder` over hand-editing manifests.

### Agent conduct rules (apply to every workflow)
1. **Check the manifest before creating**: `search_content` by title beats a duplicate pack with a different slug.
2. **Never leave `correct` unresolved** on a verbatim import; the pack uploads with flagged warnings otherwise.
3. **Never place assets outside the pack folder** the pack publishes from — students resolve bare filenames against THAT folder.
4. **State ownership**: on a shared instance, note in your reply which objects you created/edited and their ids, so review traffic is traceable.
5. **Respect the blocks rule every time**: it is the ONE house standard rejected by review; re-slice after every structural edit to a >20-item pack.
6. **Run the §6 checklist before you submit**: cover test, five plausible options, one testing point, no flaw from the A.8 table, an explanation that teaches. A flagged flaw is fixed, not shipped.
7. **Render-check the markdown and figures before you submit** (§7, §8): no setext lines, no four-space indents, a delimiter row on every table, no lists or headings on a flashcard, every image path resolving, every figure captioned with its source.

---

## 11. Troubleshooting & Edge Cases

| Symptom | Cause | Fix |
|---|---|---|
| `TypeError … toLocaleLowerCase` when submitting a written prompt / `[object Object]` lines in rubric UI | Rubric shape mismatch (objects vs the renderer's string assumption) — historic bug, fixed in `qbank-pool.ts` normalizers | Author OBJECT rubrics (`{ id, criterion, maxPoints }`); both shapes render now, objects preferred |
| Pack appears twice / count inflated in "new content" alerts AND the manifest | Same pack reachable through two category folders, or two files with the same basename in one folder | One pack = one folder; basename uniqueness per folder is required |
| Explanations numbering re-run every edit | Id-conventional (sequential) items reordered between saves | Preserve ids when reordering; only NEW items get fresh sequential ids |
| Chapter filter shows nothing though blocks exist | `start`/`end` don't cover the pool positions used by the player (mixed ordering: passages→questions→stems→prompts) | Slice Blocks against the COMBINED pool order, not per-array |
| Images 404 in the session but render in the local folder view | Pack URL prefix differs (local dev `/osler-content/...` vs worker `/v1/content/...`) | Never hardcode a prefix in content; bare filenames / relative paths get resolved at render |
| Admin body reads truncated at 20000 chars | Default cap, flagged with `truncated: true` | Pass `maxChars: 0` only when you truly need the whole body |
| Import refuses with stale-token errors | `export_content_packs` downloaded a while ago and packs changed since | Re-export; `dryRun` first to see matches; per-item refusals never abort the batch |
| Publish refused "live file changed" + silent draft divergence | A hotfix happened without `sync_draft_from_published` | `sync_draft_from_published` (heal) or `force: true` only when discarding live-only content is understood |
| Manifest drift: pack exists in R2 but not students | Manifest generator never re-ran after disk/rclone change | `npm run generate-manifests` (local) / `adopt_folder`/`backfill_folder` + `regenerate_manifest_folder` (worker) |
| A `.meta.json` shows as a pack sidecar in my listing | Excluded from manifests by design, but visible to raw R2 walks | Ignore it as content; it is the article's metadata sidecar |
