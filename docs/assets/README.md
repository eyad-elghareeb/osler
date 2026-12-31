# Showcase assets

Screenshots and showcase material for Osler. Kept deliberately: these feed
the README, release posts and social updates, so do not delete them as
"unused" — an asset with no code reference is still doing its job here.

## Where things live

| Location | What |
| --- | --- |
| `docs/assets/screenshots/desktop/` | Desktop-width app screenshots |
| `docs/assets/screenshots/mobile/` | Phone-width app screenshots |
| `docs/assets/screenshots/admin/` | Admin panel screenshots |
| `docs/assets/screenshots/pdf/` | PDF reader / ink screenshots |
| [`../../public/assets/`](../../public/assets/) | Icons and social images shipped with the app |
| [`../../public/press-kit/`](../../public/press-kit/) | Press-kit assets |
| [`../social/`](../social/midterm-update/README.md) | Social post artwork and its HTML sources |

## Naming

```
<surface>-<lang>-<width>.png
```

- `surface` — kebab-case screen name, e.g. `library`, `quiz-session`,
  `pdf-reader-ink`, `admin-dashboard`.
- `lang` — `en` or `ar`. Capture both for any screenshot used in the
  English-primary / Arabic-parallel README pair.
- `width` — CSS pixel width of the viewport captured, e.g. `1440`,
  `390`, `1180` (tablet). The width in the name is the width it was taken
  at, not the image's pixel size on a retina capture.

Example: `screenshots/mobile/library-ar-390.png`,
`screenshots/pdf/pdf-reader-ink-en-1180.png`.

## Capture rules

- Real app, real content shape — no mockups passed off as screenshots.
- Osler screens and Osler demo content only — never a screenshot or
  content taken from another platform. The one demo warning is in the
  README showcase; do not repeat it in captions.
- No student names, emails, tokens or instance URLs in frame; use demo
  content or a disposable instance.
- Light and dark are separate captures only when the surface is being
  shown for its theming; suffix `-dark` after the width then.
- Replace a screenshot in place when the UI changes; the name is the
  contract the README links against.

## Current README showcase set

Captured 2026-12-29 from the real running app at `e403fe96`, with the
plugin set (marketplace, detail modal and every official plugin surface)
refreshed 2026-12-31 at `9827ab01` via
`--only=plugins-marketplace,plugin-detail,plugin-calculator,plugin-anki,plugin-webhooks,plugin-pomodoro,plugin-spotlight,plugin-notion,plugin-excalidraw,plugin-translate,plugin-voice`,
with marketplace/detail/calculator/Upsilon refreshed again the same day
on the clean-room calculator + Upsilon tree via
`--only=plugins-marketplace,plugin-detail,plugin-calculator,plugin-upsilon`
(the capture mocks the official catalog from the real
`plugins/<name>/manifest.json` files, installed for the demo student).
The original set was captured from the real running app (production
build served locally, dark theme, desktop 1280x800 + phone 390x844) with
`node scripts/screenshot-press-kit.mjs --showcase`. The capture mirrors the
repo's bundled demo packs from disk, mocks the Worker API with fictional
demo data (demo student, demo batches/users), and seeds the demo student's
own progress, sessions, notes and study-tracker board locally — no real
student data and no live instance. GIFs are frame sequences of real
interactions (answering, rating, browsing, ticking a to-do, inking). The
PDF reader is fed a one-page fictional lecture generated at capture time
and labelled "DEMO CONTENT" in-frame, because the repo ships no PDF; the
freehand circle is held so the smart-inking shape snap is the app's own.
Written-answer AI grading is shown ungraded: a graded result would need a
real model call, and a mocked grade would be fabricated.

Stills are WebP (quality 80) capped at 1024 px wide (mobile 390 px)
rather than PNG, and GIFs are palette-optimised at 2.5 fps capped at
880 px (mobile 360 px); the naming contract above otherwise holds, with
the extension naming the format. English is primary in the root README,
Arabic is the parallel set in `README.ar.md`, and the GIFs are shared by
both.

| File | Size |
|---|---|
|`screenshots/admin/admin-analytics-en-1280.webp` | 23.9 KB |
|`screenshots/admin/admin-batches-en-1280.webp` | 33.7 KB |
|`screenshots/admin/admin-content-en-1280.webp` | 27.4 KB |
|`screenshots/admin/admin-dashboard-en-1280.webp` | 27.3 KB |
|`screenshots/admin/admin-users-en-1280.webp` | 28.8 KB |
|`screenshots/desktop/dashboard-ar-1280.webp` | 21.5 KB |
|`screenshots/desktop/dashboard-en-1280.webp` | 23.7 KB |
|`screenshots/desktop/flashcard-study-en-1280.webp` | 8.6 KB |
|`screenshots/desktop/flashcards-ar-1280.webp` | 18.3 KB |
|`screenshots/desktop/flashcards-en-1280.webp` | 18.9 KB |
|`screenshots/desktop/library-ar-1280.webp` | 38.0 KB |
|`screenshots/desktop/library-en-1280.gif` | 110.7 KB |
|`screenshots/desktop/library-en-1280.webp` | 39.5 KB |
|`screenshots/desktop/notes-ar-1280.webp` | 16.3 KB |
|`screenshots/desktop/notes-en-1280.webp` | 16.4 KB |
|`screenshots/desktop/osce-en-1280.webp` | 26.7 KB |
|`screenshots/desktop/profile-ar-1280.webp` | 17.5 KB |
|`screenshots/desktop/profile-en-1280.webp` | 19.4 KB |
|`screenshots/desktop/plugin-anki-en-1280.webp` | 12.9 KB |
|`screenshots/desktop/plugin-calculator-en-1280.webp` | 25.2 KB |
|`screenshots/desktop/plugin-detail-en-1280.webp` | 39.9 KB |
|`screenshots/desktop/plugin-excalidraw-en-1280.webp` | 5.9 KB |
|`screenshots/desktop/plugin-google-translate-en-1280.webp` | 27.1 KB |
|`screenshots/desktop/plugin-notion-library-en-1280.webp` | 16.9 KB |
|`screenshots/desktop/plugin-pomodoro-en-1280.webp` | 26.7 KB |
|`screenshots/desktop/plugin-spotlight-en-1280.webp` | 10.9 KB |
|`screenshots/desktop/plugin-voice-dictation-en-1280.webp` | 23.1 KB |
|`screenshots/desktop/plugin-webhooks-en-1280.webp` | 8.9 KB |
|`screenshots/desktop/plugins-marketplace-en-1280.webp` | 44.1 KB |
|`screenshots/desktop/qbank-custom-ar-1280.webp` | 19.9 KB |
|`screenshots/desktop/qbank-custom-en-1280.webp` | 22.7 KB |
|`screenshots/desktop/qbank-session-en-1280.gif` | 131.0 KB |
|`screenshots/desktop/qbank-tracker-en-1280.webp` | 22.3 KB |
|`screenshots/desktop/qbank-urworld-en-1280.webp` | 27.8 KB |
|`screenshots/desktop/settings-ai-en-1280.webp` | 34.3 KB |
|`screenshots/desktop/settings-plugins-en-1280.webp` | 44.1 KB |
|`screenshots/desktop/study-plan-ar-1280.webp` | 13.4 KB |
|`screenshots/desktop/study-plan-en-1280.webp` | 14.5 KB |
|`screenshots/desktop/study-tracker-ar-1280.webp` | 31.0 KB |
|`screenshots/desktop/study-tracker-en-1280.gif` | 168.6 KB |
|`screenshots/desktop/study-tracker-en-1280.webp` | 34.6 KB |
|`screenshots/desktop/videos-en-1280.webp` | 11.5 KB |
|`screenshots/desktop/written-en-1280.webp` | 21.6 KB |
|`screenshots/mobile/dashboard-ar-390.webp` | 18.3 KB |
|`screenshots/mobile/dashboard-en-390.webp` | 19.4 KB |
|`screenshots/mobile/flashcards-en-390.gif` | 161.0 KB |
|`screenshots/mobile/notes-en-390.webp` | 11.4 KB |
|`screenshots/mobile/study-tracker-en-390.webp` | 18.1 KB |
|`screenshots/pdf/pdf-ink-en-1280.gif` | 100.5 KB |
|`screenshots/pdf/pdf-reader-en-1280.webp` | 46.8 KB |

Total: about 1.7 MB for both READMEs. When refreshing, keep alt text in
both READMEs and verify every relative path resolves.

## Provenance audit (2026-12-29)

Every image, animation and demo asset in the repository was audited for
third-party platform material. The single demo-content warning lives in
the root README showcase (and its Arabic counterpart) — it is deliberately
not repeated per screenshot. `npm run audit:trademarks` guards the names
and that single warning.

| Assets | Count | Provenance |
|---|---:|---|
| `docs/assets/screenshots/**` (WebP stills + GIFs) | 54 | Captured from the real Osler app (production build, e2e harness, bundled demo content, demo student). Visually re-checked: every frame is Osler UI; the question/flashcard shown come from the demo packs below; the PDF GIF draws on a one-page demo lecture labelled "DEMO CONTENT" in-frame. No third-party platform screen, logo or content. |
| `docs/social/midterm-update/*.png` | 4 | Drawn in HTML/CSS from Osler's own dark theme; sources (`*.html`, `social.css`) sit beside the exports. No screenshots. |
| `public/assets/icon.svg`, `icons/*.png`, `favicon.png` | 8 | Osler's own mark (pulse/cross drawn in the SVG); PNGs are rasterisations of it. |
| `public/assets/og-image.png`, `public/assets/og/*.png` | 8 | Generated by `scripts/generate-social-images.js` from `public/osler.config.json` and the app design tokens. Regenerated on every build. |
| `public/press-kit/` | 0 assets | `manifest.json` only, with an empty `entries` list — no press images are bundled. |
| `native-instance-manager/docs/*.png` | 7 | Screenshots of Osler's own instance-manager app showing demo instance names; no third-party content. |
| `native-instance-manager/icons/*.png` | 21 | Rasterised at 64px from icon paths declared in the manager's own source (see `native-instance-manager/src/icons.rs`). The GitHub mark is nominative — it labels the GitHub integration. |
| `public/osler-content/**` demo packs | 70 files | Fictional demo corpus written for Osler (see [`../demo-content.md`](../demo-content.md)): questions, flashcards, OSCE stations, articles. The 10 pack images are hand-drawn SVG schematics (ECG traces, a CT/CXR sketch, a lab panel for the fictional "St. Osler General Hospital"), not scans or screenshots. No external URLs in the corpus. |
| `public/osler-content/videos/**` | 11 entries | Placeholder demo entries only: `EXAMPLE####` ids, instructor "Osler demo placeholder", description says so. No third-party video is bundled or embedded; an operator adds their own. |
| `scripts/e2e/fixtures/pdf-sample.mjs`, `scripts/shell-harness/fixtures/sample.pdf` | 2 | Generated sample PDFs with fictional text, test fixtures only; never shipped in a content manifest. |

Binary metadata was scanned too: no banned brand name appears in any
tracked file name or file bytes (text or binary) outside the marked
legacy-migration literals the trademark guard allows. Font binaries are
third-party open fonts — see [`../NOTICE.md`](../NOTICE.md).
