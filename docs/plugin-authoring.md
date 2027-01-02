# Make your own Osler plugin — step by step

Anyone can make an Osler plugin. A plugin is **one declarative
`manifest.json`** — no code runs in Osler, ever. The host renders your
pages, search entries, context-menu items, dashboard card, navigation
page, quiz theme, question/flashcard/article/command-palette actions
and settings fields with Osler's own UI, per student,
only after that student reviews and consents to your permissions. If you
need real compute, run your own service and receive signed webhooks.

Canonical contract (capability matrix, limits, API): [`plugins.md`](plugins.md).
Machine-readable schema: [`../plugins/_schema/manifest.schema.json`](../plugins/_schema/manifest.schema.json).
Working example using every surface: [`../plugins/sample/`](../plugins/sample/README.md).
Arabic summary: [`plugins.ar.md`](plugins.ar.md).

## 1. Scaffold

```bash
npm run plugin:init -- my-plugin --id com.example.my-plugin --name "My plugin"
# one surface only:
npm run plugin:init -- my-theme --surface quiz-theme
# surfaces: all | page | search | context-menu | dashboard | navigation | quiz-theme | progress | webhook | question | flashcard | article | command-palette
```

This writes `plugins/my-plugin/` — one folder per plugin, the same
structure the official plugins use (`plugins/anki`, `plugins/calculator`,
…; see [`../plugins/README.md`](../plugins/README.md)). The folder root
is the installable package: `manifest.json`, `README.md` and optional
`LICENSE` are exactly what the ZIP carries; `index.json` and
`receiver.mjs` (a webhook receiver you host yourself) stay outside it.
Copying `plugins/sample/` and editing its manifest works the same way. The default `all` template already
contains a working example of every surface — delete what you don't use
and remove its permission too. Minimal permissions install better: the
consent card names every one.

## 2. Edit the manifest

Rules that bite:

- **Every label needs English AND Arabic** (`{"en": "...", "ar": "..."}`).
- `id` is yours (`com.example.my-plugin`); `osler.*` is reserved. External
  and local installs are always **community** trust, whatever you declare.
- Link/event hosts must be in `networkDomains` (+ `network.declared`).
  Declare a specific registrable domain (`hooks.example.com`,
  `myname.github.io`): public suffixes and shared-hosting platforms
  (`github.io`, `co.uk`, `workers.dev`, `netlify.app`, …) are refused.
- Declared-only capabilities (`export.content`, `import.content`,
  `notifications.send`, `ai.provider`, events `content.published` /
  `user.registered`) are refused at validation until they go live —
  do not request them.
- No JS/HTML/CSS/SVG/iframe/font/image URL/selector/template anywhere.
  Everything is declarative data the host renders.
- Settings fields must never ask for passwords, one-time codes, or
  payment/ID credentials — validation refuses those labels.

### Templates per surface

**Custom page + navigation** (`ui.page`, `ui.navigation`, max 1 nav page):

```json
"pages": [{
  "id": "com.example.my-plugin.page", "path": "home", "navigation": true,
  "label": {"en": "My plugin", "ar": "إضافتي"},
  "blocks": [{"type": "text", "body": {"en": "Hello", "ar": "أهلًا"}}]
}]
```

**Search entry** (`ui.search`, max 10; static, matched locally, 4 shown):

```json
"searchItems": [{
  "id": "com.example.my-plugin.search",
  "label": {"en": "My plugin", "ar": "إضافتي"},
  "keywords": {"en": ["timer"], "ar": ["مؤقت"]},
  "actionId": "com.example.my-plugin.open-page"
}]
```

**Context-menu action** (`ui.contextMenu`, max 3; receiving the selected
text additionally needs `ui.contextSelection`, and the student confirms
each send):

```json
"actions": [{
  "id": "com.example.my-plugin.send-selection", "slot": "context.menu",
  "label": {"en": "Send selection", "ar": "ابعت التحديد"},
  "kind": "webhook", "target": "plugin.action"
}]
```

**Contextual actions** — one slot + one permission each, max 3 per
slot, rendered by the host menu with your plugin's name beside every
label. Link/event/progress actions confirm first, naming the
destination. Context is identifiers only, never content:

```json
"actions": [
  {"id": "com.example.my-plugin.question", "slot": "question.actions",
   "label": {"en": "Send this question", "ar": "ابعت السؤال ده"},
   "kind": "webhook", "target": "plugin.action"},
  {"id": "com.example.my-plugin.flashcard", "slot": "flashcard.actions",
   "label": {"en": "Open my plugin", "ar": "افتح إضافتي"},
   "kind": "page", "target": "com.example.my-plugin.page"},
  {"id": "com.example.my-plugin.article", "slot": "lesson.toolbar",
   "label": {"en": "Open my plugin", "ar": "افتح إضافتي"},
   "kind": "page", "target": "com.example.my-plugin.page"},
  {"id": "com.example.my-plugin.command", "slot": "command.palette",
   "label": {"en": "Open my plugin", "ar": "افتح إضافتي"},
   "kind": "page", "target": "com.example.my-plugin.page"},
  {"id": "com.example.my-plugin.note", "slot": "notes.actions",
   "label": {"en": "Open my plugin", "ar": "افتح إضافتي"},
   "kind": "page", "target": "com.example.my-plugin.page"},
  {"id": "com.example.my-plugin.video", "slot": "video.toolbar",
   "label": {"en": "Open my plugin", "ar": "افتح إضافتي"},
   "kind": "page", "target": "com.example.my-plugin.page"},
  {"id": "com.example.my-plugin.plan", "slot": "plan.actions",
   "label": {"en": "Open my plugin", "ar": "افتح إضافتي"},
   "kind": "page", "target": "com.example.my-plugin.page"}
]
```

Permissions: `ui.questionActions`, `ui.flashcardActions`,
`ui.lessonToolbar`, `ui.commandPalette`, `ui.notesActions`,
`ui.videoToolbar`, `ui.planActions` (plus
`ui.action`, and the kind's own permission). Question actions appear
**only after the answer is revealed** (tutor/review) and never in a
timed or official exam; flashcard actions only after the card is
flipped; notes actions sit beside the note title in the shared notes
editor (Notes studio and the QBank/flashcard/library notes panel) and
hide during restricted sessions; video actions sit in the video
player header; plan actions sit in the study-plan page header. The event context is
`{questionRef, packUid}`, `{cardId, packUid}`, `{articleRef}`
(percent-encoded path), `{noteId}`, `{videoRef, packUid}` (authored
video id + node uid) or empty for commands and the study plan — no
question/card/article/note/video text or titles, no stream URL or
source id, no plan counts/weak topics/exam pressure, no selection,
no cohort ids. Progress actions run only
from `question.actions` (or the context menu). Scaffold one with
`npm run plugin:init -- my-plugin --surface notes` (or `video` / `plan`).

**Dashboard card** (`ui.dashboard`, max 1; opt-in extra — starts hidden,
the student shows/reorders it in Settings → Dashboard;
`"source": "progress-summary"` needs `progress.read`):

```json
"dashboardCards": [{
  "id": "com.example.my-plugin.card",
  "title": {"en": "My plugin", "ar": "إضافتي"},
  "body": {"en": "One cycle at a time.", "ar": "دورة واحدة في كل مرة."},
  "source": "progress-summary",
  "actionId": "com.example.my-plugin.open-page"
}]
```

**Quiz theme** (`ui.quizTheme`, max 5) — numeric OKLCH tokens + layout
enums only, contrast-validated (text 4.5:1, accent 3:1). Installing never
applies it; the student selects it in quiz settings like UrWorld/NBME,
and the snapshot is pinned at session start. It cannot hide controls or
change answers/timing/exam rules:

```json
"quizThemes": [{
  "id": "com.example.my-plugin.calm",
  "label": {"en": "Calm focus", "ar": "تركيز هادي"},
  "base": "urworld",
  "tokens": {
    "background": {"l": 0.97, "c": 0.02, "h": 150},
    "surface": {"l": 1, "c": 0, "h": 0},
    "text": {"l": 0.25, "c": 0.03, "h": 150},
    "accent": {"l": 0.45, "c": 0.12, "h": 150}
  },
  "layout": {"density": "comfortable", "choices": "stacked", "width": "standard",
             "header": "standard", "font": "sans", "radius": "large"}
}]
```

**Progress** — read and write are **separate permissions**
(`progress.read` / `progress.write`, the write one gets its own warning
checkbox at install). Read is aggregate-first (totals, then capped
records). Write is semantic host operations only —
`setFlagged` / `setDismissed` / `recordReview`, student-confirmed,
audited and undoable. A plugin can never assert correctness, attempt
counts, timestamps, deletions, resets or exam results:

```json
"actions": [{
  "id": "com.example.my-plugin.flag", "slot": "context.menu",
  "label": {"en": "Flag this question", "ar": "علّم على السؤال ده"},
  "kind": "progress", "target": "flag"
}]
```

**Settings** (`plugin.settings`) render host-side in the plugin's
settings modal in Settings → Plugins, merged with Osler's own UI
(text/number/boolean/select/secret; secrets are write-only):

```json
"settings": [{
  "key": "minutes", "type": "number",
  "label": {"en": "Minutes per cycle", "ar": "الدقائق في الدورة"},
  "default": 25, "min": 1, "max": 180, "step": 1
}]
```

## 3. Validate

```bash
node scripts/validate-plugin-manifest.mjs plugins/my-plugin/manifest.json
```

The validator mirrors the Worker's rules; the Worker re-validates at
preview/install and wins on any conflict.

## 4. Package and share — two ways

**Local ZIP (simplest).** The package may contain only `manifest.json`,
`README` and `LICENSE` (≤512 KiB, ≤8 files):

```bash
npm run plugin:pack -- plugins/my-plugin --zip my-plugin.zip
```

Students drag the `.zip` (or a bare `manifest.json`) onto
**Settings → Plugins**. Dropping only opens the review — consent names
permissions, domains, surfaces and provenance (`Local file: name.zip`,
community, not reviewed). Nothing auto-updates: to update, they drop a
newer file and review the diff (added permissions, downgrades and
same-version changes included). Only the manifest is installed;
README/LICENSE are listed for review, never uploaded or run.

**GitHub source (updates).** Push the folder to GitHub and share the raw
`index.json` URL:

```bash
npm run plugin:pack -- plugins/my-plugin \
  --manifest-url https://raw.githubusercontent.com/YOU/REPO/main/manifest.json
```

Re-run `plugin:pack` after every manifest edit (the index pins the exact
SHA-256) and bump `version`. Consent-relevant updates park for student
approval — including description edits, since the description carries
the disclosures the student consented to. Only a bare version bump
with no consent-relevant difference auto-applies.

## 5. Test like a student

Drop your ZIP into Settings → Plugins on a test account, read the consent
card as a stranger would, install, then check every surface you declared:
search for it, right-click, look at the dashboard settings, navigation,
quiz settings, reveal a question answer, flip a flashcard, open an
article, search for your command, and the plugin's settings modal
(surface toggles live there). For webhooks, run `receiver.mjs` behind public HTTPS, add its URL
under the plugin's Webhooks, and press **Send test**.

## What a plugin cannot do

No code in Osler, no arbitrary UI/CSS, no reading other students, no
bulk content extraction (content read is small, entitled batches), no
asserting progress correctness/exam results, no hiding exam controls, no
silent install or silent permission growth. Full matrix:
[`plugins.md`](plugins.md).
