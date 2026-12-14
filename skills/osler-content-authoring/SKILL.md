---
name: osler-content-authoring
description: Comprehensive authoring and management manual for Osler medical content packs (Quiz, QBank, Flashcards, OSCE stations, Written prompts, Mixed MCQ+Written packs with chapters, Videos, Library articles, Exam packs) — schemas, the exact markdown subset every field renders, image pipelines and pack assets, MCP tool suite (incl. bulk + round-trip), safety safeguards, agent workflows, and manifest synchronization.
---

# Osler Content Authoring & Management Guide

This skill provides complete schemas, authoring patterns, MCP tool workflows, safety safeguards, and edge-case handling for creating and managing Osler medical education content.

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
      "difficulty": "medium",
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
      "difficulty": "medium",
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

Osler renders TWO distinct markdown pipelines. Knowing which one a field uses is the difference between content that renders and content that shows raw pipes.

### A. The inline subset (`renderRichText`) — Quiz / Bank / Written / Flashcard / EMQ fields

Question stems, options (non-MCQ contexts), explanations, passage `content`, prompt/prompts, card faces (`front`, `back`, cloze `text`, `extra`) use `src/lib/osler/richtext.ts` — **an intentionally narrow, safe markdown subset**, NOT a full markdown engine. (OSCE station fields, including `task`, are rendered as PLAIN text — author them as plain sentences.)

| Feature | Syntax | Supported |
|---|---|---|
| Bold | `**text**` | ✅ |
| Italic | `*text*` (single asterisks) | ✅ |
| Inline code | `` `code` `` | ✅ |
| Links | `[label](https://…)` — http/https/mailto only, `target=_blank` | ✅ |
| Inline images | `![alt](src)` and `<img src="…">` | ✅ (see §5) |
| GFM tables | pipe rows + `|---|` delimiter row | ✅ (aligned columns, `tabular-nums` on numeric cells, `\|` escapes a literal pipe) |
| Line breaks | every `\n` becomes a break | ✅ |
| Trailing backslash cleanup | a lone `\` at line end is dropped (PDF/OCR artifact) | ✅ |
| HEADINGS (#), BLOCKQUOTES (>), LISTS (-, 1.), code FENCES (```), footnotes | — | ❌ render as literal text — never author them in these fields |

Rules for agent authoring in this subset:
1. **No `\n\n` paragraph semantics** — blank lines are just two breaks. Structure stems with tables or `<details>` blocks, not heading hierarchy.
2. **Escape pipes in tables** as `\|` when a cell must contain a literal `|` (rarely needed; prefer rewording).
3. **Tables are the structured-data tool**: lab panels, vitamin deficiencies, drug classes. Any column of pure numbers gets tabular alignment automatically.
4. **`<details>/<summary>` works** in most rich-text surfaces (raw HTML tag passes through unescaped) — use it for expandable differentials inside explanations, exactly as in Library articles.
5. URLs are scheme-checked: `javascript:` and other non-http(s)/mailto/data:image schemes are DROPPED silently. Relative image paths are resolved (§5).
6. **Arabic content**: the subset is bidi-safe; keep `\n` breaks between logical lines rather than relying on `<br>` stacking mid-sentence.

### B. The full pipeline — Library articles (`.md`)

Library articles run the remark/rehype pipeline (frontmatter + full GFM markdown → `.library-article` HTML):

- Everything in §A, PLUS: headings h1–h6, bullet/numbered lists, code fences (``` with language), footnotes, autolinks, nested blockquotes.
- **Blockquotes become callouts** when the first line carries an Obsidian-style marker: `> [!tip] Custom Title`, also `[!question]`, `[!pearl]`, `[!exam-alert]`, `[!mnemonic]`, plus the standard set (`note`, `abstract`/`summary`/`tldr`, `info`, `success`/`check`, `warning`/`caution`, `danger`/`error`, `failure`, `bug`, `example`, `quote`). Aliases accepted; the marker's optional remainder becomes the callout title.
- **Mermaid diagrams**: fenced ` ```mermaid ` blocks render as interactive diagrams.
- **`<details>/<summary>`** for expandable clinical pearls.
- Images: `![alt](images/file.png)` (see §5).
- Editorial typography is applied automatically (hanging punctuation, balanced headings, lead-paragraph emphasis, pull quotes, refined code and strong) — author plain markdown; do not hand-style.

### C. Rendering safety contract

All rich-text fields are HTML-ESCAPED FIRST, then a whitelist of known tags survives (`img`, `details`, `summary`, tables). Authoring arbitrary HTML (divs, spans with style, script) will not execute and mostly shows as text. If content needs emphasis the subset lacks, restructure it (tables, details, callouts in articles) — do not fight the subset.

---

## 5. Image Support & Asset Pipelines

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

## 6. Authoring Workflows for Agents

### Workflow 1 — Verbatim import from a PDF (quiz/bank)
1. `parse_pdf` on the source (or read the returned text directly when the layout is standard); transcribe EXACTLY (see safeguard #4).
2. Resolve every `correct` against the inline `Answer: X` lines or the trailing key table; leave nothing inferred.
3. Build the body: house schema §1, sequential ids, `difficulty` (1–5) and `tags` carried from the source when present, **Block chapters when n > 20** (`{ id: "block-N", title: "Block N", start, end }`).
4. Image scan: if the PDF referenced figures, transcribe stems WITHOUT the figure and either (a) re-draw described figures as markdown tables, or (b) attach `images` when the user supplied files (upload via `upload_asset`, reference bare filenames).
5. `validate_content` with the exact `contentType` → fix every warning → `create_content_pack` (draft unless told to publish) → `submit_for_review` on content_admin scope.
6. Report: item counts, errors table (if any), `warnings` you resolved, and what you did NOT transcribe (missing key, unreadable page).

### Workflow 2 — Authoring a fresh pack (explicit instruction to compose)
Same shape as Workflow 1 but: write for the exam's house style (clinical-vignette stems, one-best-answer 5 options, explanations that teach the discriminating feature AND why the closest distractor is wrong, tagged by system + topic), difficulty spread biased to the user's stage (preclinical → mostly 1–3; clerkship → 2–4), and EMQ sets when the user asks for pattern-recognition drills. Everything still flows through `validate_content` → draft → submit.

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

---

## 7. Troubleshooting & Edge Cases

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
