# Pomodoro timer (`osler.pomodoro`, official)

A floating focus timer that stays with you while you study.

- `manifest.json` — the installable package root and single source of
  truth (see `../README.md`): the `floating.widgets` host-widget
  action, the `command.palette` action ("Start focus timer" in global
  search, `ui.commandPalette` permission) and the timer settings
  (focus/break/long-break/cycles/notify) are declared there; edit +
  bump `version` + rebuild to change them. Adding the command surface
  in 1.1.0 parks as a pending update for existing installs until the
  student consents to the new permission.
- `src/pomodoro.ts` — pure timestamp-based timer logic.
- `src/widget.tsx` — the floating widget the host renders for the
  manifest's widget action (host widgets are reserved for `osler.*`;
  community plugins use the declarative surfaces instead).

Pack it like any plugin: `npm run plugin:pack -- plugins/pomodoro --zip pomodoro.zip`
(the `osler.*` id is reserved, so re-installing needs your own id).
