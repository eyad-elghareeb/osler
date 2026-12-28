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
- No student names, emails, tokens or instance URLs in frame; use demo
  content or a disposable instance.
- Light and dark are separate captures only when the surface is being
  shown for its theming; suffix `-dark` after the width then.
- Replace a screenshot in place when the UI changes; the name is the
  contract the README links against.
