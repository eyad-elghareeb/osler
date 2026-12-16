# Rules for the native Instance Manager

Read this before writing a line of UI code in this folder. These are not style preferences; each
one is a defect we already paid for.

## 1. Never lay out text by hand

Every string that reaches the screen must go through fastframe-ui's text path:

- use `fastframe_ui::bidi::layout_job` or `fastframe_ui::bidi::layout_field` when you lay out
  text yourself;
- use a `Label` (or any fastframe-ui component) rather than building a galley;
- use `bidi::layout_field` as the layouter for any `TextEdit`.

A hand-made `LayoutJob` fed straight to `ui.painter()` bypasses `bidi::reorder`, and Arabic then
renders with its words in the wrong order: the first word of a sentence lands on the left. It
looks perfect in English, which is why this is a rule and not a note. Measured, with pictures:
`REUSE-AND-ARABIC.md`, Part 2.

The stack this depends on, and why: egui must be patched to `crmne/egui` branch `apps-0.38`
(git revision pinned, see the app's `Cargo.toml`), and the app must set
`FASTFRAME_EGUI_BIDI = "1"` under `[env]` in `.cargo/config.toml`. Without the env var
`fastframe_ui::bidi::REORDERS` is `false` and every label silently renders in logical order.

## 2. Parity is counted, not claimed

`PARITY.md` is the list. A screen is done when its rows in that document are covered: fields,
actions, states, error paths, side effects. Do not mark something done because it looks right;
mark it done because the checklist line it belongs to is satisfied.

Error sentences that the Tauri app shows must keep their exact wording unless the checklist says
otherwise, because users and support threads refer to them.

## 3. The Tauri app is not to be touched from here

The shipped app is `tauri-admin/`. Nothing in this folder may change its build, its releases, or
its behaviour. Shared code lives in `crates/osler-core` and both apps depend on it; see
`CRATE-SPLIT.md`.

## 4. Long work never runs on the frame thread

One `Job` per action, work on a thread, progress over a channel, `Waker::wake()` after each
batch, cancellation through an atomic plus a child-process kill. Details in `PARITY.md`, section
16.
