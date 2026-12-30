# Drawing pages / Excalidraw (`osler.excalidraw`, official)

Sketch pages inside Notes, beside your text notes in the same folders.
Drawings autosave to the student's account (1 MiB total; uninstalling
deletes the drawings).

- `manifest.json` — the installable package root and single source of
  truth (see `../README.md`): the `notes.actions` host-widget action,
  `plugin.data` permission and the 1 MiB storage quota live there.
- `src/scene.ts` — scene model, quota accounting, plugin id.
- `src/data.ts` — scene persistence through the same plugin-data API
  any plugin uses (`plugin.data` + manifest quota).
- `src/surface.tsx` — the drawing surface Notes mounts (host widget,
  reserved for `osler.*`).

Pack it like any plugin: `npm run plugin:pack -- plugins/excalidraw --zip excalidraw.zip`
(the `osler.*` id is reserved, so re-installing needs your own id).
