# My Content — محتواي

Your own questions and articles in Osler, in a separate **My Content**
section. Off by default, free, first-party and host-rendered: install it
from Settings → Plugins.

## Where your content lives

- **Local only.** Questions, articles, folders, tags and images live in
  this device's browser storage (IndexedDB), capped at 256 MB /
  10,000 items / 1,000 folders. Nothing is uploaded, synced or backed
  up by Osler, and the AI assistant / AI written grading are disabled
  for these questions so their text is never sent to an AI provider.
- **Shared on the device.** The library is not tied to one account:
  anyone signed in on this device with the plugin enabled sees the same
  library. That is a deliberate choice — do not store anything here you
  would not leave on a shared device.
- **Export is your backup.** Export JSON downloads the whole library
  (images embedded). Importing that file on another device restores it.
- **Uninstall deletes.** Uninstalling warns with your question/article
  count and size, offers an export first, then deletes the local
  database. Disabling the plugin keeps the data.
- **Progress is native.** Solving uses the normal Osler QBank player and
  core, so attempts, flags and due-review behave like any session.
  Progress records sync with your account like native progress (they
  carry no question text and no tags); the content itself never leaves
  the device. Peer answer statistics are never sent for your questions.
  Progress is not split by cohort or semester — the library is the same
  in every scope, so attempts, flags and due-review follow you across
  a semester switch.

## What you can add

- Questions: single choice, multiple choice, written (model answer +
  rubric), extended matching (EMQ), and passage questions — added
  manually or imported from JSON.
- Articles: Markdown text with images, read in the plugin section.
- Folders and tags for organisation; global search finds your items
  while the plugin is enabled. The manual editor can create a folder
  inline (a same-name folder is reused, case-insensitively), and every
  image's alt text and caption are editable there — imported, kept,
  explanation, sub-question and newly picked images alike.
- Images: PNG, JPEG, WebP or GIF (up to 4 per image list — item,
  explanation, or sub-question — 5 MB each). They
  are decoded and re-encoded on the device (metadata stripped, animated
  GIFs keep their first frame) and stored as local blobs. Remote image
  URLs and SVG are refused — local content makes no network requests.
- Exhibits (HTML/iframe/audio/video attachments), flashcards and OSCE
  stations are not part of this plugin.

## Import format (version 1)

```json
{
  "format": "osler-my-content",
  "version": 1,
  "folders": [{ "name": "Cardiology" }],
  "questions": [
    {
      "type": "mcq",
      "title": "MI marker",
      "stem": "Most specific marker of myocardial infarction?",
      "options": ["CK-MB", "Troponin I", "Myoglobin"],
      "correct": 1,
      "explanation": "Troponin I is cardiac-specific.",
      "folder": "Cardiology",
      "tags": ["cardio"],
      "difficulty": 3,
      "images": [{ "data": "data:image/png;base64,…", "alt": "ECG" }]
    },
    {
      "type": "multi",
      "stem": "Which are beta-blockers?",
      "options": ["Metoprolol", "Amlodipine", "Atenolol"],
      "correct": [0, 2],
      "scoring": "partial"
    },
    {
      "type": "written",
      "prompt": "Discuss the types of shock.",
      "modelAnswer": "Hypovolaemic, cardiogenic, distributive, obstructive…",
      "rubric": [{ "criterion": "Names all four types", "points": 2 }]
    },
    {
      "type": "emq",
      "theme": "Chest pain",
      "instruction": "For each patient, choose the most likely diagnosis.",
      "options": ["MI", "Pulmonary embolism", "GERD"],
      "stems": [{ "stem": "Crushing central pain, sweating.", "correct": 0 }]
    },
    {
      "type": "passage",
      "passage": "A 60-year-old man presents with…",
      "questions": [
        { "stem": "Most likely diagnosis?", "options": ["A", "B"], "correct": 0 },
        { "type": "multi", "stem": "Select all that apply.", "options": ["A", "B", "C"], "correct": [0] }
      ]
    }
  ],
  "articles": [
    { "title": "Shock notes", "body": "# Shock\n\nMarkdown text…", "folder": "Cardiology" }
  ]
}
```

Rules enforced on import (the whole file is refused if any item fails —
nothing is partially imported):

- File ≤ 25 MB, ≤ 2000 items, ≤ 200 folders, ≤ 100 images.
- Unknown fields are dropped; ids in the file are ignored and
  regenerated; folders are referenced by name with `folder` or by a
  declared folder `id` with `folderId` (unknown names are created).
  Folder names are case-insensitively unique: "Cardiology"
  and "cardiology" are the same folder, in the file and on the device.
  Ids and names are separate namespaces, so a folder id that equals
  another folder's name does not capture its references.
  A `questions`/`articles` field that is present but not an array
  refuses the whole file rather than importing the other list alone.
- Raw HTML and every markdown destination — inline, reference,
  angle-bracket, entity-obfuscated, bare-URL and relative links/images
  alike — are stripped from text (labels/alt text stay), at import and
  again at render. Markdown is kept and rendered through Osler's
  sanitising pipeline.
- Images must be embedded data URLs whose bytes match their declared
  PNG/JPEG/WebP/GIF type; SVG is refused. Header dimensions are checked
  against a 25-megapixel cap before any decode.
- Exact duplicates are skipped on import (same content, folder, tags
  and image shape): restoring a backup onto a device that already
  holds it, or importing one file twice, does not double the library.
  The import toast reports how many were skipped.
- Export warns when the backup exceeds one import file's caps
  (25 MB / 2,000 items / 200 folders / 100 images) and so cannot be
  re-imported in one piece.

Export produces exactly this format, with no internal ids.

## Permissions

`ui.action`, `ui.page`, `ui.navigation`, `ui.search`, `progress.read`.
No network domains, no server plugin-data storage
(`storageQuotaBytes: 0` is that server quota): the library is
device-local by design, capped at 256 MB on the device, and that
figure is stated in the manifest description the consent screen shows.
Import/export are this plugin's own host-rendered UI over your local
file, not the declared-only `import.content`/`export.content`
capabilities (which would mean importing into native Osler content).
