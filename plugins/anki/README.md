# Anki export (`osler.anki`, official)

Send questions and flashcards to Anki Desktop (local AnkiConnect) or
download an `.apkg` for mobile.

- `manifest.json` — the installable package root and single source of
  truth (same structure as any community plugin; see `../README.md`).
  Edit + bump `version` + rebuild to change it.
- `src/anki-connect.ts` — AnkiConnect client + .apkg building
  (first-party host code, not in the ZIP).
- `src/export-dialog.tsx` — the export dialog the host opens for the
  manifest's `anki-export` actions (requires `export.anki`, same rule
  as any plugin).

Pack it like any plugin: `npm run plugin:pack -- plugins/anki --zip anki.zip`
(the `osler.*` id is reserved, so re-installing needs your own id).
