# Scientific calculator (`osler.calculator`, official)

fx-991ES PLUS running its original firmware in the browser. The
student supplies their own firmware file once in the plugin settings;
it stays in that browser only and is deleted on uninstall. The
firmware is never bundled in this folder or the ZIP.
[`FIRMWARE.md`](FIRMWARE.md) explains, in Arabic and English, the
legitimate ways to obtain that file (a dump of your own calculator,
or extraction from a licensed official emulator where its licence
and local law allow it) and what is not legitimate.

- `manifest.json` — the installable package root and single source of
  truth (see `../README.md`): widget/context-menu/settings actions,
  the navigation page, search item and speed/haptic/copy-format
  settings are declared there.
- `src/calculator.ts` — emulator core wiring, firmware inspection,
  settings, key data. `src/calculator-copy.ts` — result/expression
  copy extraction.
- `src/surface.tsx` — calculator page/floating surface;
  `src/widget.tsx` — floating button + window; `src/install.ts` —
  install gate; `src/settings.tsx` — firmware section of the plugin
  settings. All first-party host code, not in the ZIP.

Pack it like any plugin: `npm run plugin:pack -- plugins/calculator --zip calculator.zip`
(the `osler.*` id is reserved, so re-installing needs your own id).
