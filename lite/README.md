# Q-Bank Lite

An experimental, **dependency-free** Q-Bank client for Osler.

Plain HTML, CSS and JavaScript — no React, no Tailwind, no build step, no
`node_modules`. It reads the **same content** the full app serves (the same
Cloudflare Worker, the same R2 buckets) and renders the **same design**, but
in a fraction of the weight.

> **Status: local prototype.** Nothing here is deployed. It is an experiment
> in "how little client do we actually need to study?".

---

## Run it

Any static server works — the files are plain ES modules.

```bash
# from the repo root
python -m http.server 8899 --directory lite
# → http://127.0.0.1:8899/
```

### The one thing to know: the worker pins CORS

The worker allows exactly **one** browser origin — the instance's own
`ALLOWED_ORIGIN`. Every other origin gets `403 Origin is not allowed`, so a
page served from `localhost` **cannot** read the live worker directly.

That is not a bug to work around; it is the instance's security posture.
There are three honest ways to run the lite client:

**1 · The live worker's content, through a local proxy (recommended).**
`scripts/mock-api.mjs --proxy <worker-url>` forwards the same routes
server-side. A server-side forward carries no `Origin` header, so the worker
accepts it — and the browser talks to `127.0.0.1` as usual.

```bash
node lite/scripts/mock-api.mjs --proxy https://osler-cloud.eyad-elghareeb.workers.dev
# → open http://127.0.0.1:8899/?api=http://127.0.0.1:8898
```

**2 · The repository's own content, offline.**
The same script without `--proxy` serves `public/osler-content/qbank` through
the worker's exact routes. Zero network traffic — ideal for UI work.

```bash
node lite/scripts/mock-api.mjs
# → open http://127.0.0.1:8899/?api=http://127.0.0.1:8898
```

**3 · Served from the instance's own origin.**
The lite build is static, so dropping the folder into the app's `public/`
serves it from the same origin the worker allows — the live worker then
works with no proxy and no CORS change.

Point the client anywhere with `?api=` (the query wins over everything else):

```
http://127.0.0.1:8899/?api=http://127.0.0.1:8898
```

---

## What it does

| Surface | What it is |
|---|---|
| **Hub** | The Q-Bank content tree: folders one level at a time, pack cards with question counts, per-pack progress, and a search field. |
| **Session** | The full quiz screen: the navy exam-mode bar, the desktop question strip, the draggable split between the question and the explanation, a scroll-snap gallery (or a single-question pager), option states, flags, the timer and the keyboard shortcuts. |
| **Results** | The score ring, the stat tiles and the per-question review with All / Missed / Flagged filters. |
| **Tracker** | Lifetime stats and the list of finished sessions. |

Supported content shapes: `quiz` (MCQ), `bank` (passages + sub-questions),
`written` (prompts) and `mixed`. EMQ sets render with their theme banner and
their shared option list.

### Session settings

The sliders button in the session bar opens:

- **Tutor / Timed** — Tutor reveals every answer as you go; Timed hides them
  until the test ends and runs a countdown.
- **Question order** — in order, or shuffled when the session starts.
- **Scrolling gallery** — on: one question per page, snapped; off: one
  question, with next/previous as the only way through it.
- **Split explanation** — on: the explanation lives in its own column; off:
  it renders under the question.
- **Text size** — small / medium / large stems.

### Keyboard

| Key | Action |
|---|---|
| `1`–`9`, `A`–`J` | Pick the matching option |
| `→` / `Enter` | Next question |
| `←` | Previous question |
| `F` | Flag the current question |
| `Esc` | Close the settings popover |

Right-click (or long-press) an option to strike it through.

---

## How it talks to the worker

Three read-only, CDN-cacheable GET routes — the same ones the full app uses:

```
GET /v1/content-version                        → { version }
GET /v1/content-manifests/qbank/manifest.json  → the pack tree
GET /v1/content/qbank/<pack>/<file>.json       → a pack body
```

Everything is cached in the browser's **Cache API** under the URL that
carries `?v=<stamp>`. A publish bumps the stamp, so a repeat visit costs
**zero** worker invocations and the client stays fast and offline-capable.

---

## Design tokens

`css/tokens.css` is a hand-ported copy of the token block in
`src/app/globals.css` — the same oklch values, the same radius scale, the
same elevation scale, the same semantic status colours. `css/app.css` is a
flattened port of the Q-Bank studio's Tailwind recipes.

Two deliberate differences from the host app:

- **Only the built-in `dark` and `light` themes.** The full app's 14 custom
  palettes are not ported — the lite build is a study surface, not a theming
  showcase.
- **Web fonts come from Google Fonts.** The host app self-hosts them through
  `next/font`; a no-build vanilla client has no such pipeline. The stack
  degrades to the system UI font if the request fails.

---

## Layout

```
lite/
  index.html          the shell
  css/tokens.css      design tokens (ported from globals.css)
  css/app.css         components (ported from the Q-Bank studio)
  js/
    config.js         worker base URL, engine metadata, answer letters
    api.js            worker client + Cache API layer
    store.js          localStorage: settings, question progress, sessions
    markdown.js       a small safe markdown subset
    content.js        tree walking, pack loading, question-pool flattening
    hub.js            the hub (folders, pack cards, tracker)
    session.js        the quiz session
    results.js        the results screen
    themes.js         dark / light
    util.js           small shared helpers
    icons.js          inline SVG icons
  scripts/
    mock-api.mjs      local mock of the content worker
    verify.mjs        headless-Chrome smoke test
```

---

## Verify it

`scripts/verify.mjs` boots the client against the **local mock** (never the
live worker), drives the hub, a folder, a session, an answer, the settings
popover, the theme toggle, the results screen and the mobile layout, and
fails on any console error.

```bash
node lite/scripts/verify.mjs
# → screenshots in lite/.verify/
```

Point the same run at a real worker through the proxy:

```bash
node lite/scripts/verify.mjs --proxy https://osler-cloud.eyad-elghareeb.workers.dev
```

It needs `playwright-core` (already in the repo's `node_modules`) and a
local Chrome install.

---

## Not in the lite build

Deliberately out of scope — the features that need the full app's machinery:

- Cloud accounts, sync, and the shared question tracker
- Scheduled exams (the proctored `exam` engine and its D1 binding)
- AI assistant, calculator, lab values, notes, annotations
- Custom test builder, OSCE stations, flashcards, library, video
- i18n — the UI is English only (Arabic *content* still renders RTL)
