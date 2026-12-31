# Graphing calculator (Upsilon) — `osler.upsilon`

Official, off by default: install it from Settings → Plugins. It works
like the scientific calculator plugin (`osler.calculator`): a full
page, a draggable/resizable floating widget, a context-menu entry and
a search entry.

## Osler provides the shell, you supply epsilon.js

Osler provides the shell: the calculator body, screen bezel and key
legends are drawn by Osler's own CSS (modified background, Osler
branding — no upstream artwork). Osler does **not** bundle, host or
upload the Upsilon simulator itself. In the plugin settings you load
only your own `epsilon.js` once (a legacy `simulator.zip` is accepted
too, but only its `epsilon.js` is kept); it is
stored only in this browser's IndexedDB, bound to your account on
this device, never sent to the server, and deleted when you uninstall
the plugin or reset local data.

Why student-supplied? Upsilon (a fork of Omega, itself a fork of
NumWorks' Epsilon) is released under **CC BY-NC-SA 4.0** — non-commercial
and share-alike — which does not allow Osler (AGPL, with paid plans)
to redistribute the compiled simulator inside the plugin. Loading
your own copy locally is the same route the scientific calculator
uses for firmware. The official repository is
https://github.com/UpsilonNumworks/Upsilon — open source, but the
NC term is why Osler links to it instead of bundling/hosting the
simulator. See `PACKAGE.md` in this folder for how to obtain
or build a package legitimately and what the file must contain.

## Isolation

The package you load is code, so it never runs in the Osler page. It
runs in a sandboxed frame with an opaque origin (no access to your
Osler account, cookies, storage or the network — its content
security policy allows no connections at all). Only Osler's drawn
body, its screen and its keys live in that frame; the surrounding
chrome (close, drag, settings) is Osler's.

## Settings

- Simulator file (`epsilon.js`): load / replace / remove, plus reset the
  floating position.
- Calculator language (the simulator's own languages; Arabic is not
  one of them, so English is the default).
- Vibrate on key press.

NumWorks is a trademark of NumWorks SAS. Upsilon, Omega and Epsilon
are not affiliated with Osler; the name is used only to say which
simulator package this plugin loads.

Key legends use embedded Nunito Bold (SIL Open Font License 1.1,
see NUNITO-OFL.txt), scaled to the original body.
